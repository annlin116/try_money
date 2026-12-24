#!/usr/bin/env node
/* 模擬操盤手：每次排程跑完 build.py 之後執行。
 * 讀 docs/data/snapshots.json（每檔最近幾個收盤日的指標與籌碼），
 * 把還沒處理過的日期逐日交給 rules.trade 判斷，照收盤價成交、記帳，寫回 docs/data/sim.json。
 * 只用「已收盤」的資料交易；盤中的資料不下單。
 * 第一次執行（還沒有 sim.json）會把快照裡的所有日期都跑一遍，這些交易標成「回測」。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const R = require("../docs/rules.js");
const BT = require(path.join(__dirname, "..", "docs", "backtest.js"));

const ROOT = path.resolve(__dirname, "..");
const VERSION = 9;   // 9：台股盤中更新時當場成交；8：   // 8：冷卻期（單檔、全場）、硬停損 8%；7：   // 7：手動紀錄固定日期價格；   // 6：隔天開盤成交、硬停損、大盤濾網；   // 5：國泰網路下單手續費（2.8 折、最低 1 元）；4：爆量要收紅K、計入手續費與證交稅、預設不試單
// 版本：2＝台股 1 張／半張、美股 2 股／1 股；3：三段式防守線＋分級進場
const DATA = process.env.SIM_DATA_DIR || path.join(ROOT, "docs", "data");  // 測試時可指定別的資料夾

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf-8")); } catch { return fallback; }
}

/** 手動紀錄（config 的 trader_manual）：
 *  add：清掉那檔還沒結束的這一輪、以及 date 之後的紀錄，改成手動買進，之後的日子照規則重跑；
 *  remove：把那檔目前的持倉整筆刪掉；
 *  已套用過的 add 從 config 被刪掉 → 撤銷那筆和之後的紀錄（之後不自動重跑，回到空手）。 */
function applyManual(state, manual, watch, snapshots) {
  state.manual_applied = state.manual_applied || [];
  const list = (manual || []).filter((m) => m && m.id && m.code);
  const ids = new Set(list.map((m) => m.id));
  const dropOpenRound = (code, before) => {
    const lastSell = state.trades.filter((t) => t.code === code && t.action === "賣出" && (!before || t.date < before))
      .map((t) => t.date).sort().pop() || "";
    state.trades = state.trades.filter((t) => t.code !== code || (t.date <= lastSell && (!before || t.date < before)));
    state.rounds = state.rounds.filter((r) => r.code !== code || (!before || r.exit_date < before));
    delete state.positions[code];
    delete state.last[code];
  };

  for (const id of state.manual_applied.slice()) {
    if (ids.has(id)) continue;
    const t0 = state.trades.find((t) => t.manual_id === id);
    if (t0) {
      state.trades = state.trades.filter((t) => t.code !== t0.code || t.date < t0.date);
      state.rounds = state.rounds.filter((r) => r.code !== t0.code || r.entry_date < t0.date);
      delete state.positions[t0.code];
      delete state.last[t0.code];
    }
    state.manual_applied = state.manual_applied.filter((x) => x !== id);
  }

  for (const m of list) {
    if (state.manual_applied.includes(m.id)) continue;
    const meta = watch.stocks.find((x) => x.code === m.code);
    if (!meta) continue;
    if (m.op === "remove") {
      dropOpenRound(m.code, null);
      state.manual_applied.push(m.id);
      continue;
    }
    if (m.op !== "add") continue;
    let { date, price } = m;
    const fixed = (state.manual_resolved || {})[m.id];
    if (fixed) { date = date || fixed.date; if (!(price > 0)) price = fixed.price; }
    const snaps = (snapshots[m.code] || []).filter((x) => !R.isWeekend(x.date)).sort((a, b) => a.date.localeCompare(b.date));
    if (date && R.isWeekend(date)) {
      // 週末沒有交易：改成那之前最近的交易日（快照裡有就用快照，沒有就往前推到週五）
      const before = snaps.filter((x) => x.date <= date).pop();
      if (before) date = before.date;
      else { const d = new Date(date + "T00:00:00Z"); while (R.isWeekend(d.toISOString().slice(0, 10))) d.setUTCDate(d.getUTCDate() - 1); date = d.toISOString().slice(0, 10); }
    }
    if (!date || !(price > 0)) {
      const lastSnap = snaps[snaps.length - 1];
      if (!lastSnap) continue;                       // 還沒有收盤資料，下次再套用
      date = date || lastSnap.date;
      if (!(price > 0)) price = (snaps.find((x) => x.date === date) || lastSnap).ind.close;
    }
    dropOpenRound(m.code, date);
    if (state.pending) delete state.pending[m.code];
    const s = { code: m.code, name: meta.name, type: meta.type, style: meta.style, market: meta.market,
      data_date: date, ind: { close: price } };
    const shares = m.shares > 0 ? Math.round(m.shares) : R.lotShares(s, "buy");
    const act = meta.style === "存股" ? "加碼" : "買進";
    const why = `手動新增：以 ${price} 買進 ${shares} 股`;
    const { pos, record } = R.applyExec(null, { action: act, why, exec: { type: "buy", shares } }, s);
    pos.buys = 1;
    pos.manual_id = m.id;
    record.manual = true;
    record.manual_id = m.id;
    state.trades.push(record);
    state.trades.sort((a, b) => a.date.localeCompare(b.date));
    state.positions[m.code] = pos;
    state.processed[m.code] = date;
    state.last[m.code] = { date, action: act, confidence: "中", reason: why + "。", trigger: null, warnings: [] };
    state.manual_applied.push(m.id);
    if (!m.date || !(m.price > 0)) (state.manual_resolved = state.manual_resolved || {})[m.id] = { date, price };
  }
}

/**
 * 台股盤中（早上、中午那幾次更新）：
 * ① 前一晚收盤後掛的單，用今天開盤價成交；② 用目前價格判斷，要動作就用目前價格當場成交。
 * 一檔一天最多盤中成交一次；盤中成交過的，晚上收盤那次不再判斷。防守線只在收盤時更新。
 */
function intradayPhase(state, watch, th, sOf, book, weakOf) {
  state.intraday = state.intraday || {};
  const live = watch.stocks.filter((m) => m.market !== "US" && m.data_kind === "盤中" && m.ind && m.data_date && !R.isWeekend(m.data_date));
  if (!live.length) return;
  const date = live[0].data_date;
  for (const k of Object.keys(state.intraday)) if (state.intraday[k] !== date) delete state.intraday[k];
  // 大盤（富邦台50）盤中有沒有跌破月線
  const P = R.params(th);
  const idx = watch.stocks.find((m) => m.code === (P.mkt_tw || "006208"));
  const weakNow = idx && idx.data_date === date && idx.ind && idx.ind.month_line ? !idx.ind.month_line.above : !!weakOf.TW[date];
  for (const meta of live) {
    const code = meta.code;
    if (meta.data_date !== date || (state.processed[code] && state.processed[code] >= date)) continue;
    if (state.intraday[code] === date) continue;                     // 今天盤中已經成交過
    if (state.trades.some((t) => t.code === code && t.date === date && t.manual)) continue;
    const snap = { date, ind: meta.ind, chips: meta.chips };
    const s = { ...sOf(meta, snap), volume_partial: true, market_weak: weakNow };
    const fills = [];
    const pend = state.pending[code];
    if (pend && pend.decided < date) {                               // ① 開盤成交昨晚的掛單
      const f = R.fill(s, state.positions[code] || null, pend);
      if (f.pos) state.positions[code] = f.pos; else delete state.positions[code];
      delete state.pending[code];
      book(meta, f.records);
      fills.push(...f.records.map((r) => r.action));
    }
    const pos = state.positions[code] || null;
    if (!pos) s.block_new = R.guardBlock(state.guard, s, th);
    const a = R.trade(s, pos, th);
    if (a.exec) {                                                     // ② 目前價格當場成交（防守線不在盤中更新）
      const r = R.applyExec(pos, { ...a, update: null }, s);
      if (r.pos) state.positions[code] = r.pos; else delete state.positions[code];
      if (r.record) { r.record.exec_at = "intraday"; r.record.time = meta.data_time; book(meta, [r.record]); fills.push(a.action); }
      state.intraday[code] = date;
    }
    state.last[code] = { date, action: a.action, confidence: a.confidence, reason: a.reason, trigger: a.trigger,
      warnings: a.warnings, passed: a.passed, total: a.total, pending: null, filled: fills,
      intraday: true, time: meta.data_time };
  }
}

function run({ watch, snapshots, state, now, manual, history }) {
  const th = watch.thresholds;
  const keep = state && state.manual_resolved;            // 手動紀錄當初決定的日期／價格，重算時沿用
  if (state && state.version !== VERSION) state = null;   // 交易規則改過（例如股數），整本重新回測
  const initial = !state;
  state = state || { version: VERSION, created_at: now, positions: {}, trades: [], rounds: [], last: {}, processed: {} };
  state.pending = state.pending || {};   // 收盤後掛的單，下一個交易日開盤成交
  if (keep) state.manual_resolved = { ...keep, ...(state.manual_resolved || {}) };
  if (initial) state.backtest = { note: "第一次執行時用最近幾個收盤日回測", run_at: now, until: {} };
  applyManual(state, manual, watch, snapshots);

  // 大盤狀態（台股看富邦台50、美股看 VT）：用快照裡那天的收盤是否在月線下
  const P = R.params(th);
  const weakOf = {};
  for (const [m, idx] of [["TW", P.mkt_tw || "006208"], ["US", P.mkt_us || "VT"]]) {
    weakOf[m] = {};
    for (const x of snapshots[idx] || []) weakOf[m][x.date] = !!(x.ind && x.ind.month_line && !x.ind.month_line.above);
  }

  // 一天一天、所有股票一起走：先全部開盤成交，再全部收盤判斷（冷卻期要看到當天所有虧損出場）
  state.guard = state.guard || R.newGuard();
  const todo = {};   // date → [{meta, snap}]
  for (const meta of watch.stocks) {
    const code = meta.code;
    for (const snap of snapshots[code] || []) {
      if (state.processed[code] && snap.date <= state.processed[code]) continue;
      if (R.isWeekend(snap.date)) continue;                       // 週六日不交易
      (todo[snap.date] = todo[snap.date] || []).push({ meta, snap });
    }
  }
  const sOf = (meta, snap) => ({ code: meta.code, name: meta.name, type: meta.type, style: meta.style, market: meta.market,
    data_date: snap.date, volume_partial: false, ind: snap.ind, chips: snap.chips,
    market_weak: !!weakOf[meta.market === "US" ? "US" : "TW"][snap.date] });
  const book = (meta, records) => {
    for (const record of records) {
      record.backtest = initial;
      state.trades.push(record);
      if (record.round) state.rounds.push({ code: meta.code, name: meta.name, market: meta.market, ...record.round, backtest: initial });
      R.guardRecord(state.guard, record, th);
    }
  };
  for (const date of Object.keys(todo).sort()) {
    const items = todo[date].filter(({ meta }) => {
      if (state.trades.some((t) => t.code === meta.code && t.date === date && (t.manual || t.exec_at === "intraday"))) {   // 這天已經手動新增或盤中成交過
        state.processed[meta.code] = date;
        return false;
      }
      return true;
    });
    const filled = {};
    for (const { meta, snap } of items) {                           // 開盤：成交前一天的掛單
      const pend = state.pending[meta.code];
      if (!pend) continue;
      const f = R.fill(sOf(meta, snap), state.positions[meta.code] || null, pend);
      if (f.pos) state.positions[meta.code] = f.pos; else delete state.positions[meta.code];
      delete state.pending[meta.code];
      filled[meta.code] = f.records.map((r) => r.action);
      book(meta, f.records);
    }
    for (const { meta, snap } of items) {                           // 收盤：判斷今天的動作
      const code = meta.code;
      const s = sOf(meta, snap);
      const pos = state.positions[code] || null;
      if (!pos) s.block_new = R.guardBlock(state.guard, s, th);
      const { pos: next, pending, records, a } = R.decide(s, pos, th);
      book(meta, records);
      if (next) state.positions[code] = next; else delete state.positions[code];
      if (pending) state.pending[code] = pending; else delete state.pending[code];
      state.last[code] = { date, action: a.action, confidence: a.confidence, reason: a.reason,
        trigger: a.trigger, warnings: a.warnings, passed: a.passed, total: a.total,
        pending: pending ? pending.action : null, filled: (filled[code] || []).concat(records.map((r) => r.action)) };
      state.processed[code] = date;
      if (initial) state.backtest.until[code] = date;
    }
  }
  intradayPhase(state, watch, th, sOf, book, weakOf);

  state.updated_at = now;
  delete state.capital;
  state.equity = equityFromHistory(state, history);
  state.stats = stats(state, watch);
  return state;
}

/** 用 history.json 的每日收盤重算資產曲線（從第一筆交易那天起）。沒有 history 就不算。 */
function equityFromHistory(state, history) {
  if (!history || !state.trades.length) return null;
  const first = state.trades[0].date;
  const closes = {}, dateSet = new Set();
  const col = history.cols.indexOf("close"), dcol = history.cols.indexOf("date");
  for (const [code, meta] of Object.entries(history.stocks)) {
    closes[code] = {};
    for (const r of meta.rows) if (r[dcol] >= first) { closes[code][r[dcol]] = r[col]; dateSet.add(r[dcol]); }
  }
  for (const t of state.trades) dateSet.add(t.date);
  return BT.equityCurve(state.trades, closes, [...dateSet].sort());
}

function openRoundsOf(state, watch) {
  return Object.entries(state.positions).map(([code, p]) => {
    const w = watch.stocks.find((x) => x.code === code);
    const close = w && w.ind && w.ind.close;
    return BT.openRound(code, { ...p, name: w ? w.name : code, market: w ? w.market : "" }, typeof close === "number" ? close : p.avg_cost);
  });
}

/** 已實現／未實現損益（分台股、美股）、勝率、賺賠比、期望值、最大回撤。 */
function stats(state, watch) {
  const closeOf = {};
  for (const s of watch.stocks) if (s.ind) closeOf[s.code] = s.ind.close;
  const by = { TW: { realized: 0, unrealized: 0, invested_open: 0 }, US: { realized: 0, unrealized: 0, invested_open: 0 } };
  const cur = (m) => (m === "US" ? "US" : "TW");
  for (const t of state.trades) if (typeof t.pnl === "number") by[cur(t.market)].realized += t.pnl;
  for (const [code, p] of Object.entries(state.positions)) {
    const meta = watch.stocks.find((s) => s.code === code);
    const c = cur(meta ? meta.market : "TWSE");
    const price = closeOf[code];
    if (typeof price === "number") by[c].unrealized += (price - p.avg_cost) * p.shares;
    by[c].invested_open += p.avg_cost * p.shares;
  }
  const rounds = state.rounds;
  const wins = rounds.filter((r) => r.pnl > 0).length;
  return {
    currency: by,
    rounds: rounds.length,
    wins,
    win_rate: rounds.length ? (wins / rounds.length) * 100 : null,
    avg_round_pct: rounds.length ? rounds.reduce((a, r) => a + r.pct, 0) / rounds.length : null,
    open_positions: Object.keys(state.positions).length,
    trades: state.trades.length,
    health: BT.metrics(rounds, state.equity, openRoundsOf(state, watch)),
  };
}

if (require.main === module) {
  const watch = readJSON(path.join(DATA, "watch.json"), null);
  const snap = readJSON(path.join(DATA, "snapshots.json"), null);
  if (!watch || !snap) { console.error("找不到 watch.json 或 snapshots.json，先跑 python -m pipeline.build"); process.exit(1); }
  const before = readJSON(path.join(DATA, "sim.json"), null);
  const nTrades = before ? before.trades.length : 0;
  const cfg = readJSON(path.join(ROOT, "config", "watchlist.json"), {});
  const history = readJSON(path.join(DATA, "history.json"), null);
  const state = run({ watch, snapshots: snap.snapshots, state: before, now: watch.generated_at,
    manual: cfg.trader_manual, history });
  fs.writeFileSync(path.join(DATA, "sim.json"), JSON.stringify(state));
  const fresh = state.trades.slice(nTrades);
  console.log(`${before ? "" : "（首次執行：回測）"}新交易 ${fresh.length} 筆；持倉 ${state.stats.open_positions} 檔；已完成 ${state.stats.rounds} 輪`);
  for (const t of fresh) console.log(`  ${t.date} ${t.code} ${t.name} ${t.action} ${t.shares} 股 @ ${t.price}${typeof t.pnl === "number" ? `  損益 ${t.pnl.toFixed(0)}` : ""}`);
}

module.exports = { run, stats, applyManual };
