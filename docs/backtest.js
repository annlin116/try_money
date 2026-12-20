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
    };
    let chips;
    if (Array.isArray(o.chip)) chips = { applicable: true, total: o.chip[0], trap: { triggered: !!o.chip[1] } };
    else chips = { applicable: false, reason: meta.type === "台股個股" ? "超過籌碼回溯範圍" : "不適用" };
    return { date: o.date, ind, chips, chipSkipped: o.chip === 0 && meta.type === "台股個股" };
  }

  /** 從交易紀錄和每日收盤價算資產曲線（分台股、美股）。capital：{TW, US} 起始資金。 */
  function equityCurve(trades, closes, dates, capital) {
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
          h.avg = (h.avg * h.shares + t.price * t.shares) / (h.shares + t.shares);
          h.shares += t.shares;
        }
        if (h.shares > 0) hold[t.code] = h; else delete hold[t.code];
      }
      const unreal = { TW: 0, US: 0 };
      for (const [code, h] of Object.entries(hold)) {
        const c = closes[code] && closes[code][d];
        if (isNum(c)) lastClose[code] = c;
        const px = isNum(lastClose[code]) ? lastClose[code] : h.avg;
        unreal[cur(h.market)] += (px - h.avg) * h.shares;
      }
      for (const m of ["TW", "US"]) out[m].push({ date: d, value: capital[m] + realized[m] + unreal[m] });
    }
    return out;
  }

  function maxDrawdown(series) {
    let peak = -Infinity, mdd = 0, at = null;
    for (const p of series) {
      if (p.value > peak) peak = p.value;
      const dd = peak > 0 ? (peak - p.value) / peak : 0;
      if (dd > mdd) { mdd = dd; at = p.date; }
    }
    return { pct: mdd * 100, date: at };
  }

  /** 四個體檢數字＋報酬率。rounds：完整結束的每一輪（賣光才算一輪），用每輪報酬 % 計算，台美股可以合在一起看。 */
  function metrics(rounds, equity, capital) {
    const wins = rounds.filter((r) => r.pnl > 0), losses = rounds.filter((r) => r.pnl <= 0);
    const avg = (a) => (a.length ? a.reduce((x, r) => x + r.pct, 0) / a.length : null);
    const n = rounds.length;
    const wr = n ? wins.length / n : null;
    const avgWin = avg(wins), avgLoss = losses.length ? Math.abs(avg(losses)) : null;
    const res = {
      rounds: n, wins: wins.length, losses: losses.length,
      win_rate: wr === null ? null : wr * 100,
      avg_win_pct: avgWin, avg_loss_pct: avgLoss,
      payoff: avgWin !== null && avgLoss ? avgWin / avgLoss : null,
      expectancy_pct: wr === null ? null : wr * (avgWin || 0) - (1 - wr) * (avgLoss || 0),
      avg_round_pct: avg(rounds),
      by_market: {},
    };
    for (const m of ["TW", "US"]) {
      const s = (equity && equity[m]) || [];
      const last = s.length ? s[s.length - 1].value : capital[m];
      res.by_market[m] = {
        capital: capital[m], final: last,
        pnl: last - capital[m],
        return_pct: capital[m] ? ((last - capital[m]) / capital[m]) * 100 : null,
        mdd: maxDrawdown(s),
      };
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
   * @param o.capital  {TW, US}
   */
  function backtest(o) {
    const H = o.history;
    const trades = [], rounds = [], positions = {};
    const closes = {};
    const dateSet = new Set();
    let chipSkipped = 0, chipDays = 0;
    const want = o.codes ? new Set(o.codes) : null;
    for (const [code, meta] of Object.entries(H.stocks)) {
      if (want && !want.has(code)) continue;
      if (o.market !== "all" && cur(meta.market) !== o.market) continue;
      if (!o.includeCore && meta.style === "存股") continue;
      closes[code] = {};
      let pos = null;
      for (const row of meta.rows) {
        const snap = decodeRow(H.cols, row, meta);
        if (snap.date < o.from || snap.date > o.to || Rules.isWeekend(snap.date)) continue;
        closes[code][snap.date] = snap.ind.close;
        dateSet.add(snap.date);
        if (meta.type === "台股個股") { chipDays++; if (snap.chipSkipped) chipSkipped++; }
        const s = { code, name: meta.name, type: meta.type, style: meta.style, market: meta.market,
          data_date: snap.date, volume_partial: false, ind: snap.ind, chips: snap.chips };
        const a = Rules.trade(s, pos, o.th, o.params);
        const r = Rules.applyExec(pos, a, s);
        pos = r.pos;
        if (r.record) {
          trades.push(r.record);
          if (r.record.round) rounds.push({ code, name: meta.name, market: meta.market, ...r.record.round });
        }
      }
      if (pos) positions[code] = { ...pos, name: meta.name, market: meta.market, last_close: closes[code][[...Object.keys(closes[code])].pop()] };
    }
    trades.sort((a, b) => a.date.localeCompare(b.date) || a.code.localeCompare(b.code));
    const dates = [...dateSet].sort();
    const equity = equityCurve(trades, closes, dates, o.capital);
    return { trades, rounds, positions, equity, dates, metrics: metrics(rounds, equity, o.capital),
      chip: { skipped: chipSkipped, total: chipDays } };
  }

  const api = { backtest, metrics, equityCurve, maxDrawdown, decodeRow };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Backtest = api;
})(typeof window !== "undefined" ? window : globalThis);
