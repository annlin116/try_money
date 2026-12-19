/* 操盤手規則：把指標轉成「買進／加碼／減碼／續抱／賣出／觀望」。
 * 全部是固定規則，不呼叫 AI；理由裡的每個數字都直接取自資料。
 * 網頁本身就是操盤手：沒持倉時判斷要不要買進，持倉中判斷加碼、減碼、續抱或賣出。
 * 同一份規則給 pipeline/sim.js（逐日模擬記帳）和網頁（顯示）共用。
 */
(function (root) {
  "use strict";

  // 固定股數：台股買進 1 張、加碼／減碼半張；美股買進 2 股、加碼／減碼 1 股
  const LOTS = { TW: { buy: 1000, step: 500 }, US: { buy: 2, step: 1 } };
  const MAX_BUYS = 3;                             // 一檔最多買 3 次（首次買進＋加碼 2 次）

  const isNum = (n) => typeof n === "number" && isFinite(n);
  const r2 = (n, d) => (isNum(n) ? n.toLocaleString("zh-TW", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—");
  const sg = (n, d = 1) => (isNum(n) ? `${n > 0 ? "+" : ""}${n.toFixed(d)}%` : "—");
  const digits = (s) => (s.market === "US" ? 2 : isNum(s.ind && s.ind.close) && s.ind.close >= 1000 ? 0 : 2);
  const currency = (s) => (s.market === "US" ? "US" : "TW");

  /** 買進標準逐項檢查。 */
  function buyChecks(s, th) {
    const i = s.ind || {};
    const ml = i.month_line, ma = i.ma;
    const useChips = s.chips && s.chips.applicable;
    const c = [];
    c.push({ key: "month", label: "站上月線且距月線 0～+8%",
      ok: !!ml && ml.above && ml.dist_pct <= 8,
      miss: !ml ? "月線資料不足" : !ml.above ? `仍在月線下（${sg(ml.dist_pct)}）` : `距月線 ${sg(ml.dist_pct)} 偏遠，不追高` });
    c.push({ key: "ma", label: "均線多頭排列或剛轉強",
      ok: !!ma && (ma.state === "多頭排列" || ma.just_turned_bull),
      miss: ma && ma.state ? `均線${ma.state}` : "均線資料不足" });
    const partial = s.volume_partial;
    c.push({ key: "vol", label: `量比 ≥${th.volume_confirm}`,
      ok: !partial && isNum(i.volume_ratio) && i.volume_ratio >= th.volume_confirm,
      miss: partial ? "盤中量未完整，收盤再確認量比" : isNum(i.volume_ratio) ? `量比僅 ${i.volume_ratio.toFixed(2)}` : "量比資料不足" });
    c.push({ key: "rsi", label: "RSI 50–70",
      ok: isNum(i.rsi14) && i.rsi14 >= 50 && i.rsi14 <= 70,
      miss: !isNum(i.rsi14) ? "RSI 資料不足" : i.rsi14 > 75 ? `RSI ${i.rsi14.toFixed(0)} 過熱` : i.rsi14 > 70 ? `RSI ${i.rsi14.toFixed(0)} 偏熱` : `RSI ${i.rsi14.toFixed(0)} 偏弱` });
    c.push({ key: "chg5", label: "近 5 日漲幅 ≤+10%",
      ok: isNum(i.chg5_pct) && i.chg5_pct <= 10,
      miss: isNum(i.chg5_pct) ? `近 5 日已漲 ${sg(i.chg5_pct)}，過於陡峭` : "近 5 日漲幅資料不足" });
    if (useChips) {
      const ch = s.chips;
      const trap = ch.trap && ch.trap.triggered;
      c.push({ key: "chips", label: "籌碼分 ≥+15 且無假偏多",
        ok: isNum(ch.total) && ch.total >= 15 && !trap,
        miss: !isNum(ch.total) ? "籌碼資料不足" : trap ? "觸發假偏多警戒" : `籌碼僅 +${ch.total}/30` });
    }
    return c;
  }

  /** ATR 參考價位（顯示用）：cost 有填就用成本，否則用最新價試算。 */
  function stopLevels(s, h) {
    const i = s.ind || {};
    if (!isNum(i.atr14) || !isNum(i.close)) return null;
    const atr2 = i.atr14 * 2;
    const hasCost = h && isNum(h.cost) && h.cost > 0;
    const buy = hasCost ? h.cost : i.close;
    return { hasCost, buy, atr2, stop: buy - atr2, take: buy + atr2,
      trail: isNum(i.high_close_20) ? i.high_close_20 - atr2 : null };
  }

  function facts(s, th) {
    const i = s.ind || {}, d = digits(s);
    const ml = i.month_line, ma = i.ma;
    const out = [];
    if (isNum(i.close) && ml) out.push(`收 ${r2(i.close, d)}，${ml.above ? "站上" : "低於"}月線 ${r2(ml.ma20, d)}（${sg(ml.dist_pct)}）${ml.just_reclaimed ? "，剛站回" : ml.just_broke ? "，剛跌破" : ""}`);
    if (ma && isNum(ma.ma5)) out.push(`五日線 ${r2(ma.ma5, d)}`);
    if (ma && ma.state) out.push(`均線${ma.state}${ma.just_turned_bull ? "（剛轉強）" : ""}`);
    if (isNum(i.volume_ratio)) {
      const tag = s.volume_partial ? "（盤中累計）" : i.volume_ratio >= th.volume_burst ? "（爆大量）" : "";
      out.push(`量比 ${i.volume_ratio.toFixed(2)}${tag}`);
    }
    if (isNum(i.rsi14)) out.push(`RSI ${i.rsi14.toFixed(0)}`);
    const ch = s.chips;
    if (ch && ch.applicable && isNum(ch.total)) {
      const parts = (ch.components || []).filter((x) => x.score > 0).map((x) => `${x.name} +${x.score}`);
      out.push(`籌碼 +${ch.total}/30${parts.length ? `（${parts.join("、")}）` : ""}${ch.capped ? `，原始 +${ch.raw_total} 因假偏多封頂` : ""}`);
    } else if (ch && ch.applicable) out.push("籌碼資料不足");
    else if (ch) out.push("籌碼面不適用，純看技術面");
    return out;
  }

  /**
   * 操盤手判斷一檔股票當天要做什麼。
   * @param s   一檔股票（含 ind、chips、data_date）
   * @param pos 操盤手目前的持倉 {shares, avg_cost, buys, last_buy_price, reduced, entry_date}，沒有就 null
   * @param th  {volume_confirm, volume_burst}
   * @returns {action, confidence, reason, trigger, invalidate, warnings, checks, passed, total, exec}
   *          exec：{type:"buy"|"add"|"reduce"|"sell", shares} 或 null，給模擬記帳用
   */
  function trade(s, pos, th) {
    const i = s.ind;
    const holding = !!(pos && pos.shares > 0);
    if (!i || !isNum(i.close)) {
      return { action: holding ? "續抱" : "觀望", confidence: "低", holding,
        reason: "行情資料不足，無法判斷，維持原狀。", trigger: null, invalidate: null,
        warnings: [], checks: [], passed: 0, total: 0, exec: null };
    }
    const d = digits(s);
    const close = i.close;
    const checks = buyChecks(s, th);
    const passed = checks.filter((c) => c.ok).length;
    const allBuy = passed === checks.length;
    const ma5 = i.ma && i.ma.ma5;
    const atr = i.atr14;
    const ml = i.month_line, ma = i.ma;
    const below = ml && !ml.above;
    const bear = ma && ma.state === "空頭排列";
    const trap = s.chips && s.chips.trap && s.chips.trap.triggered;
    const burst = !s.volume_partial && isNum(i.volume_ratio) && i.volume_ratio >= th.volume_burst;
    const chipTotal = s.chips && isNum(s.chips.total) ? s.chips.total : null;
    const warnings = [];
    if (trap) warnings.push("假偏多警戒：留意隔天開高倒貨風險");
    if (isNum(i.rsi14) && i.rsi14 > 75) warnings.push(`RSI ${i.rsi14.toFixed(0)} 過熱`);

    let action, confidence, why, exec = null, trigger = null, invalidate = null;
    const ma5Txt = isNum(ma5) ? r2(ma5, d) : null;

    const core = s.style === "存股";
    if (core) {
      // 存股：只加碼／減碼，不因五日線出場；加碼要和上次買價差 1×ATR 以上（漲或跌都算），沒有次數上限
      const take = holding && isNum(atr) ? pos.avg_cost + 2 * atr : null;
      const hot = isNum(i.rsi14) && i.rsi14 > 75;
      const half = holding && pos.shares > lotShares(s, "reduce") ? lotShares(s, "reduce") : 0;
      const spaced = !holding || (isNum(atr) && Math.abs(close - pos.last_buy_price) >= atr);
      if (holding && !pos.reduced && half >= 1 && ((isNum(take) && close >= take) || hot)) {
        action = "減碼"; confidence = "中";
        why = isNum(take) && close >= take
          ? `已漲到成本 ${r2(pos.avg_cost, d)}＋2×ATR＝${r2(take, d)}，減碼 ${half} 股落袋，剩下繼續存`
          : `RSI ${i.rsi14.toFixed(0)} 過熱，減碼 ${half} 股，剩下繼續存`;
        exec = { type: "reduce", shares: half };
      } else if (allBuy && spaced) {
        action = "加碼"; confidence = burst ? "高" : "中";
        why = holding ? `存股：再次符合全部買進標準，且和上次買價 ${r2(pos.last_buy_price, d)} 差 1×ATR 以上，加碼 ${lotShares(s, "add")} 股`
          : `存股：符合全部買進標準，開始存 ${lotShares(s, "buy")} 股`;
        exec = { type: holding ? "add" : "buy", shares: lotShares(s, holding ? "add" : "buy") };
      } else if (holding) {
        action = "續抱"; confidence = "中";
        why = allBuy ? `存股：離上次買價 ${r2(pos.last_buy_price, d)} 不到 1×ATR，先不加碼` : "存股：長期持有，不做短線";
      } else {
        action = "觀望";
        confidence = below || bear ? "高" : "中";
        why = `存股：等符合全部買進標準再開始存。未符合：${checks.filter((c) => !c.ok).map((c) => c.miss).join("、")}`;
      }
      if (holding) why += `。持有 ${pos.shares} 股、均價 ${r2(pos.avg_cost, d)}（${sg((close / pos.avg_cost - 1) * 100)}）`;
      trigger = holding && isNum(take) && action !== "減碼" ? `漲到 ${r2(take, d)} 或 RSI>75 減碼 ${lotShares(s, "reduce")} 股` : null;
    } else if (holding) {
      const entryDay = pos.entry_date === s.data_date;
      const take = isNum(atr) ? pos.avg_cost + 2 * atr : null;
      const hot = isNum(i.rsi14) && i.rsi14 > 75;
      const half = pos.shares > lotShares(s, "reduce") ? lotShares(s, "reduce") : 0;
      if (isNum(ma5) && close < ma5 && !entryDay) {
        action = "賣出"; confidence = "高";
        why = `收盤 ${r2(close, d)} 跌破五日線 ${ma5Txt}，全部出場`;
        exec = { type: "sell", shares: pos.shares };
      } else if (!pos.reduced && half >= 1 && ((isNum(take) && close >= take) || hot)) {
        action = "減碼"; confidence = "中";
        why = isNum(take) && close >= take
          ? `已漲到成本 ${r2(pos.avg_cost, d)}＋2×ATR＝${r2(take, d)}，先減碼 ${half} 股落袋`
          : `RSI ${i.rsi14.toFixed(0)} 過熱，先減碼 ${half} 股`;
        exec = { type: "reduce", shares: half };
      } else if (allBuy && pos.buys < MAX_BUYS && isNum(atr) && close >= pos.last_buy_price + atr) {
        action = "加碼"; confidence = burst || (chipTotal !== null && chipTotal >= 20) ? "高" : "中";
        why = `再次符合全部買進標準，且比上次買價 ${r2(pos.last_buy_price, d)} 高 1×ATR 以上（第 ${pos.buys + 1} 次買進）`;
        exec = { type: "add", shares: lotShares(s, "add") };
      } else {
        action = "續抱";
        confidence = isNum(ma5) && close < ma5 * 1.01 ? "低" : "中";
        why = entryDay && isNum(ma5) && close < ma5 ? "今天剛買進，明天起才看五日線" : `仍在五日線 ${ma5Txt ?? "—"} 之上`;
      }
      if (action !== "賣出" && ma5Txt) trigger = `收盤跌破五日線 ${ma5Txt} 就全部賣出`;
      const pnl = (close / pos.avg_cost - 1) * 100;
      why += `。持有 ${pos.shares} 股、均價 ${r2(pos.avg_cost, d)}（${sg(pnl)}）`;
    } else if (allBuy) {
      action = "買進"; confidence = burst || (chipTotal !== null && chipTotal >= 20) ? "高" : "中";
      why = `符合全部買進標準，以收盤價買進 ${lotShares(s, "buy")} 股`;
      exec = { type: "buy", shares: lotShares(s, "buy") };
      if (ma5Txt) trigger = `買進後收盤跌破五日線就賣出（目前五日線 ${ma5Txt}）`;
    } else {
      action = "觀望";
      confidence = below || bear ? "高" : passed >= checks.length - 1 ? "低" : "中";
      why = `未符合：${checks.filter((c) => !c.ok).map((c) => c.miss).join("、")}`;
      const need = checks.filter((c) => !c.ok);
      if (below && ml) trigger = `收盤站上月線 ${r2(ml.ma20, d)}，且量比 ≥${th.volume_confirm} 才重新評估`;
      else if (need.length) trigger = `補足：${need.map((c) => c.label).join("、")}`;
      if (trap && trigger) trigger += "；當沖比降到 40% 以下";
    }
    if (!core && below && chipTotal !== null && chipTotal >= 15 && action === "觀望") {
      warnings.push("籌碼分高但跌破月線，不能只靠籌碼轉買進");
    }
    return { action, confidence, holding, reason: `${facts(s, th).join("；")}。${why}。`, why,
      trigger, invalidate, warnings, checks, passed, total: checks.length, exec };
  }

  function lotShares(s, kind) {
    return LOTS[currency(s)][kind === "buy" ? "buy" : "step"];
  }

  /** 把 exec 套到持倉上，回傳 {pos, record}。sim.js 和測試共用。 */
  function applyExec(pos, a, s) {
    if (!a.exec) return { pos, record: null };
    const price = s.ind.close, date = s.data_date, e = a.exec;
    const base = { date, code: s.code, name: s.name, market: s.market, action: a.action, price, shares: e.shares, reason: a.why };
    if (e.type === "buy") {
      const p = { shares: e.shares, avg_cost: price, buys: 1, last_buy_price: price, reduced: false,
        entry_date: date, invested: price * e.shares, realized: 0 };
      return { pos: p, record: base };
    }
    if (e.type === "add") {
      const shares = pos.shares + e.shares;
      const p = { ...pos, shares, avg_cost: (pos.avg_cost * pos.shares + price * e.shares) / shares,
        buys: pos.buys + 1, last_buy_price: price, reduced: false, invested: pos.invested + price * e.shares };
      return { pos: p, record: base };
    }
    const pnl = (price - pos.avg_cost) * e.shares;
    if (e.type === "reduce") {
      const p = { ...pos, shares: pos.shares - e.shares, reduced: true, realized: pos.realized + pnl };
      return { pos: p, record: { ...base, pnl } };
    }
    // sell：整筆結束，算這一輪的總損益
    const total = pos.realized + pnl;
    return { pos: null, record: { ...base, pnl, round: { entry_date: pos.entry_date, exit_date: date,
      pnl: total, pct: (total / pos.invested) * 100 } } };
  }

  /** 整體看法：只做計數與排序，不臆測。items：[{s, a}] */
  function overview(items) {
    const valid = items.filter((x) => x.s.ind && isNum(x.s.ind.close));
    const above = valid.filter((x) => x.s.ind.month_line && x.s.ind.month_line.above).length;
    const traps = valid.filter((x) => x.s.chips && x.s.chips.trap && x.s.chips.trap.triggered);
    const hot = valid.filter((x) => isNum(x.s.ind.rsi14) && x.s.ind.rsi14 > 75);
    const by = (acts) => valid.filter((x) => acts.includes(x.a.action));
    const name = (x) => `${x.s.name}（${x.s.code}）`;
    const holding = valid.filter((x) => x.a.holding && x.a.action !== "賣出");  // 今天賣出的已不算持有
    const near = by(["觀望"]).filter((x) => x.a.total && x.a.passed === x.a.total - 1);
    const lines = [];
    lines.push(`名單 ${valid.length} 檔中 ${above} 檔站上月線${above * 2 < valid.length ? "，多數在月線下，整體偏保守" : "，過半站上月線"}。`);
    lines.push(holding.length ? `操盤手持有 ${holding.length} 檔。` : "操盤手目前空手。");
    const sells = by(["賣出"]), reds = by(["減碼"]), adds = by(["加碼"]), buys = by(["買進"]);
    if (sells.length) lines.push(`賣出：${sells.map(name).join("、")}。`);
    if (reds.length) lines.push(`減碼：${reds.map(name).join("、")}。`);
    if (adds.length) lines.push(`加碼：${adds.map(name).join("、")}。`);
    if (buys.length) lines.push(`買進：${buys.map(name).join("、")}。`);
    else lines.push("今天沒有新的買進。");
    if (near.length) lines.push(`只差一項：${near.map((x) => `${name(x)}（${x.a.checks.find((c) => !c.ok).miss}）`).join("、")}。`);
    if (traps.length) lines.push(`${traps.length} 檔觸發假偏多警戒（${traps.map((x) => x.s.name).join("、")}），慎防隔天開高倒貨。`);
    if (hot.length) lines.push(`${hot.map((x) => x.s.name).join("、")} RSI 過熱。`);
    return { text: lines.join(""), counts: { total: valid.length, above, holding: holding.length, buys: buys.length } };
  }

  /** 今日訊號標籤。 */
  function signalTags(s, th) {
    const i = s.ind;
    if (!i) return [];
    const t = [];
    if (!s.volume_partial && isNum(i.volume_ratio) && i.volume_ratio >= th.volume_burst) t.push({ cls: "warn", text: `爆大量 ${i.volume_ratio.toFixed(1)} 倍` });
    const ml = i.month_line;
    if (ml && ml.just_reclaimed) t.push({ cls: "up", text: "剛站上月線" });
    if (ml && ml.just_broke) t.push({ cls: "down", text: "剛跌破月線" });
    if (i.ma && i.ma.just_turned_bull) t.push({ cls: "up", text: "均線剛轉多" });
    const ch = s.chips;
    if (ch && ch.trap && ch.trap.triggered) {
      t.push({ cls: "warnfill", text: ch.trap.level === "強警戒" || ch.trap.suspected_hot_foreign ? "假偏多強警戒" : "假偏多警戒" });
    } else if (ch && isNum(ch.total) && ch.total >= 15) t.push({ cls: "up", text: `籌碼 +${ch.total}` });
    if (isNum(i.rsi14) && i.rsi14 > 75) t.push({ cls: "warn", text: `RSI ${i.rsi14.toFixed(0)} 過熱` });
    return t;
  }

  const api = { trade, advise: trade, applyExec, overview, buyChecks, signalTags, stopLevels, digits,
    lotShares, LOTS, MAX_BUYS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Rules = api;
})(typeof window !== "undefined" ? window : globalThis);
