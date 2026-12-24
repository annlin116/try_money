/* 回測與體檢數字：瀏覽器的「回測」分頁和 pipeline/sim.js 共用。
 * 交易規則全部來自 rules.js；這裡只負責逐日重播、資產曲線、勝率等統計。
 */
(function (root) {
  "use strict";
  const Rules = typeof module !== "undefined" && module.exports ? require("./rules.js") : root.Rules;
  const cur = (m) => (m === "US" ? "US" : "TW");
  const isNum = (n) => typeof n === "number" && isFinite(n);

  /** history.json 的精簡列 → rules.js 看得懂的 {date, ind, chips}。chip=0 代表沒有籌碼（不適用或超過回溯範圍）。 */
  function decodeRow(cols, row, meta) {
    const o = {};
    cols.forEach((c, k) => (o[c] = row[k]));
    const ind = {
      close: o.close,
      ma: { ma5: o.ma5, ma10: o.ma10, ma20: o.ma20, state: o.ma_state, just_turned_bull: !!o.turned_bull },
      month_line: isNum(o.ma20) ? { ma20: o.ma20, above: !!o.above_month, dist_pct: o.month_dist } : null,
      volume_ratio: o.volume_ratio, rsi14: o.rsi14, atr14: o.atr14, chg5_pct: o.chg5_pct,
      red: o.red === undefined || o.red === null ? undefined : !!o.red,
      open: isNum(o.open) ? o.open : undefined,
    };
    let chips;
    if (Array.isArray(o.chip)) chips = { applicable: true, total: o.chip[0], trap: { triggered: !!o.chip[1] } };
    else chips = { applicable: false, reason: meta.type === "台股個股" ? "超過籌碼回溯範圍" : "不適用" };
    return { date: o.date, ind, chips, chipSkipped: o.chip === 0 && meta.type === "台股個股" };
  }

  /** 還沒賣掉的持股，當作「今天收盤賣掉」算一輪，免得不賣的虧損不算進勝率。 */
  function openRound(code, p, close) {
    const pnl = p.realized + (close - p.avg_cost) * p.shares;
    return { code, name: p.name, market: p.market, entry_date: p.entry_date, exit_date: null, open: true,
      pnl, pct: (pnl / p.invested) * 100 };
  }

  /** 從交易紀錄和每日收盤價算累計損益曲線（分台股、美股，從 0 開始，含未實現）。
   *  操盤手每次買固定數量，所以不設起始資金；另外記下每天「投入中的成本」，報酬率用最大同時投入金額當分母。 */
  function equityCurve(trades, closes, dates) {
    const out = { TW: [], US: [] };
    const hold = {};          // code → {shares, avg, market}
    const realized = { TW: 0, US: 0 };
    const byDate = {};
    for (const t of trades) (byDate[t.date] = byDate[t.date] || []).push(t);
    const lastClose = {};
    for (const d of dates) {
      for (const t of byDate[d] || []) {
        const h = hold[t.code] || { shares: 0, avg: 0, market: t.market };
        if (t.action === "減碼" || t.action === "賣出") {
          realized[cur(t.market)] += t.pnl || 0;
          h.shares -= t.shares;
        } else {
          realized[cur(t.market)] -= t.fee || 0;          // 買進手續費
          h.avg = (h.avg * h.shares + t.price * t.shares) / (h.shares + t.shares);
          h.shares += t.shares;
        }
        if (h.shares > 0) hold[t.code] = h; else delete hold[t.code];
      }
      const unreal = { TW: 0, US: 0 }, invested = { TW: 0, US: 0 };
      for (const [code, h] of Object.entries(hold)) {
        const c = closes[code] && closes[code][d];
        if (isNum(c)) lastClose[code] = c;
        const px = isNum(lastClose[code]) ? lastClose[code] : h.avg;
        unreal[cur(h.market)] += (px - h.avg) * h.shares;
        invested[cur(h.market)] += h.avg * h.shares;
      }
      for (const m of ["TW", "US"]) out[m].push({ date: d, value: realized[m] + unreal[m], invested: invested[m] });
    }
    return out;
  }

  /** 最大回撤：累計損益從最高點往下掉最多多少錢（金額）。 */
  function maxDrawdown(series) {
    let peak = 0, mdd = 0, at = null;
    for (const p of series) {
      if (p.value > peak) peak = p.value;
      if (peak - p.value > mdd) { mdd = peak - p.value; at = p.date; }
    }
    return { amount: mdd, date: at };
  }

  /** 四個體檢數字＋損益。rounds：完整結束的每一輪；openRounds：還沒賣的，按最後收盤算。勝率等用每輪報酬 %，台美股可以合在一起看。 */
  function metrics(rounds, equity, openRounds) {
    const closed = rounds.length;
    rounds = rounds.concat(openRounds || []);
    const wins = rounds.filter((r) => r.pnl > 0), losses = rounds.filter((r) => r.pnl <= 0);
    const avg = (a) => (a.length ? a.reduce((x, r) => x + r.pct, 0) / a.length : null);
    const n = rounds.length;
    const wr = n ? wins.length / n : null;
    const avgWin = avg(wins), avgLoss = losses.length ? Math.abs(avg(losses)) : null;
    const res = {
      rounds: n, closed, open: n - closed, wins: wins.length, losses: losses.length,
      win_rate: wr === null ? null : wr * 100,
      avg_win_pct: avgWin, avg_loss_pct: avgLoss,
      payoff: avgWin !== null && avgLoss ? avgWin / avgLoss : null,
      expectancy_pct: wr === null ? null : wr * (avgWin || 0) - (1 - wr) * (avgLoss || 0),
      avg_round_pct: avg(rounds),
      by_market: {},
    };
    for (const m of ["TW", "US"]) {
      const s = (equity && equity[m]) || [];
      const pnl = s.length ? s[s.length - 1].value : 0;
      const peakInv = s.reduce((x, p) => Math.max(x, p.invested || 0), 0);
      res.by_market[m] = { pnl, peak_invested: peakInv,
        return_pct: peakInv ? (pnl / peakInv) * 100 : null, mdd: maxDrawdown(s) };
    }
    return res;
  }

  /**
   * 在瀏覽器裡回測。
   * @param o.history  history.json
   * @param o.from/o.to 'YYYY-MM-DD'
   * @param o.params   rules.js 的可調標準（DEFAULTS 的子集）
   * @param o.th       {volume_confirm, volume_burst}
   * @param o.market   'all' | 'TW' | 'US'
   * @param o.includeCore 是否包含存股（ETF 長期存）
   * @param o.codes    只測這些代號（不給就全部）
   */
  function backtest(o) {
    const H = o.history;
    const trades = [], rounds = [], positions = {};
    const closes = {};
    const dateSet = new Set();
    let chipSkipped = 0, chipDays = 0;
    const want = o.codes ? new Set(o.codes) : null;
    const th = o.th, unfilled = [];
    const P = Rules.params(th, o.params);
    // 大盤狀態：台股看富邦台50、美股看 VT 的收盤是否在月線下
    const mktWeak = { TW: {}, US: {} };
    for (const [m, idx] of [["TW", P.mkt_tw || "006208"], ["US", P.mkt_us || "VT"]]) {
      const meta = H.stocks[idx];
      if (meta) for (const row of meta.rows) { const x = decodeRow(H.cols, row, meta); mktWeak[m][x.date] = !!(x.ind.month_line && !x.ind.month_line.above); }
    }
    const weak = (m, d) => !!mktWeak[m][d];
    // 一天一天、所有股票一起走：先全部開盤成交，再全部收盤判斷（冷卻期要看到當天所有出場）
    const book = {};
    for (const [code, meta] of Object.entries(H.stocks)) {
      if (want && !want.has(code)) continue;
      if (o.market !== "all" && cur(meta.market) !== o.market) continue;
      if (!o.includeCore && meta.style === "存股") continue;
      const byDate = {};
      for (const row of meta.rows) {
        const snap = decodeRow(H.cols, row, meta);
        if (snap.date < o.from || snap.date > o.to || Rules.isWeekend(snap.date)) continue;
        byDate[snap.date] = snap;
        dateSet.add(snap.date);
        if (meta.type === "台股個股") { chipDays++; if (snap.chipSkipped) chipSkipped++; }
      }
      book[code] = { meta, byDate, pos: null, pending: null };
      closes[code] = {};
    }
    const guard = Rules.newGuard();
    const take = (code, meta, recs) => {
      for (const rec of recs) {
        trades.push(rec);
        if (rec.round) rounds.push({ code, name: meta.name, market: meta.market, ...rec.round });
        Rules.guardRecord(guard, rec, th, o.params);
      }
    };
    const sOf = (code, b, snap) => ({ code, name: b.meta.name, type: b.meta.type, style: b.meta.style, market: b.meta.market,
      data_date: snap.date, volume_partial: false, ind: snap.ind, chips: snap.chips, market_weak: weak(cur(b.meta.market), snap.date) });
    for (const d of [...dateSet].sort()) {
      for (const [code, b] of Object.entries(book)) {
        const snap = b.byDate[d];
        if (!snap) continue;
        closes[code][d] = snap.ind.close;
        if (!b.pending) continue;
        const f = Rules.fill(sOf(code, b, snap), b.pos, b.pending);
        b.pos = f.pos; b.pending = null;
        take(code, b.meta, f.records);
      }
      for (const [code, b] of Object.entries(book)) {
        const snap = b.byDate[d];
        if (!snap) continue;
        const s = sOf(code, b, snap);
        if (!b.pos) s.block_new = Rules.guardBlock(guard, s, th, o.params);
        const r = Rules.decide(s, b.pos, th, o.params);
        b.pos = r.pos; b.pending = r.pending;
        take(code, b.meta, r.records);
      }
    }
    for (const [code, b] of Object.entries(book)) {
      if (b.pending) unfilled.push({ code, name: b.meta.name, ...b.pending });
      const ds = Object.keys(closes[code]);
      if (b.pos) positions[code] = { ...b.pos, name: b.meta.name, market: b.meta.market, style: b.meta.style, last_close: closes[code][ds[ds.length - 1]] };
    }
    const openRounds = Object.entries(positions).map(([code, p]) => openRound(code, p, p.last_close));
    trades.sort((a, b) => a.date.localeCompare(b.date) || a.code.localeCompare(b.code));
    const dates = [...dateSet].sort();
    const equity = equityCurve(trades, closes, dates);
    // 已實現（賣出、減碼的損益，扣掉所有買進手續費）／未實現（結束時還抱著的，按最後收盤價）
    const split = { TW: { realized: 0, unrealized: 0 }, US: { realized: 0, unrealized: 0 } };
    for (const t of trades) {
      const m = split[cur(t.market)];
      if (t.action === "賣出" || t.action === "減碼") m.realized += t.pnl || 0;
      else m.realized -= t.fee || 0;
    }
    for (const p of Object.values(positions)) split[cur(p.market)].unrealized += (p.last_close - p.avg_cost) * p.shares;
    return { trades, rounds, positions, equity, dates, unfilled, split, metrics: metrics(rounds, equity, openRounds),
      chip: { skipped: chipSkipped, total: chipDays } };
  }

  const api = { backtest, metrics, equityCurve, maxDrawdown, decodeRow, openRound };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Backtest = api;
})(typeof window !== "undefined" ? window : globalThis);
