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

const ROOT = path.resolve(__dirname, "..");
const DATA = process.env.SIM_DATA_DIR || path.join(ROOT, "docs", "data");  // 測試時可指定別的資料夾

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf-8")); } catch { return fallback; }
}

function run({ watch, snapshots, state, now }) {
  const th = watch.thresholds;
  const initial = !state;
  state = state || { version: 1, created_at: now, positions: {}, trades: [], rounds: [], last: {}, processed: {} };
  if (initial) state.backtest = { note: "第一次執行時用最近幾個收盤日回測", run_at: now, until: {} };

  for (const meta of watch.stocks) {
    const code = meta.code;
    const snaps = (snapshots[code] || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    for (const snap of snaps) {
      if (state.processed[code] && snap.date <= state.processed[code]) continue;
      const s = { code, name: meta.name, type: meta.type, market: meta.market,
        data_date: snap.date, volume_partial: false, ind: snap.ind, chips: snap.chips };
      const pos = state.positions[code] || null;
      const a = R.trade(s, pos, th);
      const { pos: next, record } = R.applyExec(pos, a, s);
      if (record) {
        record.backtest = initial;
        state.trades.push(record);
        if (record.round) state.rounds.push({ code, name: meta.name, market: meta.market, ...record.round, backtest: initial });
      }
      if (next) state.positions[code] = next; else delete state.positions[code];
      state.last[code] = { date: snap.date, action: a.action, confidence: a.confidence, reason: a.reason,
        trigger: a.trigger, warnings: a.warnings, passed: a.passed, total: a.total };
      state.processed[code] = snap.date;
      if (initial) state.backtest.until[code] = snap.date;
    }
  }
  state.updated_at = now;
  state.stats = stats(state, watch);
  return state;
}

/** 已實現／未實現損益（分台股、美股）、勝率。 */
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
  };
}

if (require.main === module) {
  const watch = readJSON(path.join(DATA, "watch.json"), null);
  const snap = readJSON(path.join(DATA, "snapshots.json"), null);
  if (!watch || !snap) { console.error("找不到 watch.json 或 snapshots.json，先跑 python -m pipeline.build"); process.exit(1); }
  const before = readJSON(path.join(DATA, "sim.json"), null);
  const nTrades = before ? before.trades.length : 0;
  const state = run({ watch, snapshots: snap.snapshots, state: before, now: watch.generated_at });
  fs.writeFileSync(path.join(DATA, "sim.json"), JSON.stringify(state));
  const fresh = state.trades.slice(nTrades);
  console.log(`${before ? "" : "（首次執行：回測）"}新交易 ${fresh.length} 筆；持倉 ${state.stats.open_positions} 檔；已完成 ${state.stats.rounds} 輪`);
  for (const t of fresh) console.log(`  ${t.date} ${t.code} ${t.name} ${t.action} ${t.shares} 股 @ ${t.price}${typeof t.pnl === "number" ? `  損益 ${t.pnl.toFixed(0)}` : ""}`);
}

module.exports = { run, stats };
