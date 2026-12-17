/* 總評規則引擎：照規格把指標轉成「買進／加碼／持有／觀望／減碼／賣出」。
 * 全部是固定規則，不呼叫 AI；理由裡的每個數字都直接取自資料。
 * 持股（股數、成本）只在瀏覽器裡，所以判斷放在前端：沒填持股的人（朋友）看到的是未持有版本。
 */
(function (root) {
  "use strict";

  const isNum = (n) => typeof n === "number" && isFinite(n);
  const r2 = (n, d) => (isNum(n) ? n.toLocaleString("zh-TW", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—");
  const sg = (n, d = 1) => (isNum(n) ? `${n > 0 ? "+" : ""}${n.toFixed(d)}%` : "—");
  const digits = (s) => (s.market === "US" ? 2 : isNum(s.ind && s.ind.close) && s.ind.close >= 1000 ? 0 : 2);

  /** 買進標準逐項檢查（規格第 8 節，名單內個股也用同一套）。 */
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

  function stopLevels(s, h) {
    const i = s.ind || {};
    if (!isNum(i.atr14) || !isNum(i.close)) return null;
    const atr2 = i.atr14 * 2;
    const hasCost = h && isNum(h.cost) && h.cost > 0;
    const buy = hasCost ? h.cost : i.close;
    return {
      hasCost, buy, atr2,
      stop: buy - atr2,
      take: buy + atr2,
      trail: isNum(i.high_close_20) ? i.high_close_20 - atr2 : null,
    };
  }

  /** 失效價：近期支撐與 2×ATR 停損取較高者（較嚴格）。 */
  function invalidation(s, lv) {
    const sr = s.ind && s.ind.sr;
    const cands = [sr && sr.support, lv && lv.stop].filter(isNum);
    return cands.length ? Math.max(...cands) : null;
  }

  function facts(s, th) {
    const i = s.ind || {}, d = digits(s);
    const ml = i.month_line, ma = i.ma;
    const out = [];
    if (isNum(i.close) && ml) out.push(`收 ${r2(i.close, d)}，${ml.above ? "站上" : "低於"}月線 ${r2(ml.ma20, d)}（${sg(ml.dist_pct)}）${ml.just_reclaimed ? "，剛站回" : ml.just_broke ? "，剛跌破" : ""}`);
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
    if (isNum(i.atr_pct)) out.push(`ATR% ${i.atr_pct.toFixed(1)}`);
    return out;
  }

  /**
   * @param s  watch.json 裡的一檔股票
   * @param h  這檔的持股 {shares, cost}（沒有就是 undefined）
   * @param th {volume_confirm, volume_burst}
   * @returns {action, confidence, holding, reason, trigger, invalidate, checks, warnings}
   */
  function advise(s, h, th) {
    const i = s.ind;
    const holding = !!(h && isNum(h.shares) && h.shares > 0);
    if (!i || !isNum(i.close)) {
      return { action: "觀望", confidence: "低", holding, reason: "行情資料不足，無法判斷。", trigger: null, invalidate: null, checks: [], warnings: [] };
    }
    const d = digits(s);
    const checks = buyChecks(s, th);
    const passed = checks.filter((c) => c.ok).length;
    const allBuy = passed === checks.length;
    const lv = stopLevels(s, h);
    const inval = invalidation(s, lv);
    const ml = i.month_line, ma = i.ma;
    const below = ml && !ml.above;
    const bear = ma && ma.state === "空頭排列";
    const trap = s.chips && s.chips.trap && s.chips.trap.triggered;
    const burst = !s.volume_partial && isNum(i.volume_ratio) && i.volume_ratio >= th.volume_burst;
    const chipTotal = s.chips && isNum(s.chips.total) ? s.chips.total : null;
    const warnings = [];
    if (trap) warnings.push("假偏多警戒：留意隔天開高倒貨風險");
    if (isNum(i.rsi14) && i.rsi14 > 75) warnings.push(`RSI ${i.rsi14.toFixed(0)} 過熱，宜等回測`);

    let action, confidence, why;
    if (holding) {
      const close = i.close;
      if (lv && lv.hasCost && close < lv.stop) {
        action = "賣出"; confidence = "高";
        why = `已跌破停損價 ${r2(lv.stop, d)}（成本 ${r2(lv.buy, d)}−2×ATR）`;
      } else if (lv && isNum(lv.trail) && close < lv.trail && below) {
        action = "賣出"; confidence = "中";
        why = `跌破月線且跌破移動停利線 ${r2(lv.trail, d)}（試算）`;
      } else if (lv && lv.hasCost && close >= lv.take) {
        action = "減碼"; confidence = "中";
        why = `已到停利參考 ${r2(lv.take, d)}，可分批停利或把停損上移到成本`;
      } else if (lv && isNum(lv.trail) && close < lv.trail) {
        action = "減碼"; confidence = "中";
        why = `跌破移動停利線 ${r2(lv.trail, d)}（試算）`;
      } else if (below && bear) {
        action = "減碼"; confidence = "低";
        why = "跌破月線且均線空頭排列";
      } else if (isNum(i.rsi14) && i.rsi14 > 75) {
        action = "減碼"; confidence = "低";
        why = `RSI ${i.rsi14.toFixed(0)} 過熱`;
      } else if (allBuy) {
        action = "加碼"; confidence = burst || (chipTotal !== null && chipTotal >= 20) ? "高" : "中";
        why = "符合全部買進標準";
      } else {
        action = "持有"; confidence = below ? "低" : "中";
        why = below ? `跌破月線，守住 ${isNum(inval) ? r2(inval, d) : "停損"}` : "仍在月線上，趨勢未破";
      }
    } else if (allBuy) {
      action = "買進"; confidence = burst || (chipTotal !== null && chipTotal >= 20) ? "高" : "中";
      why = "符合全部買進標準";
    } else {
      action = "觀望";
      confidence = below || bear ? "高" : passed >= checks.length - 1 ? "低" : "中";
      why = `未符合：${checks.filter((c) => !c.ok).map((c) => c.miss).join("、")}`;
    }
    if (below && chipTotal !== null && chipTotal >= 15 && (action === "觀望" || action === "持有")) {
      warnings.push("籌碼分高但跌破月線，不能只靠籌碼轉買進");
    }

    // 觸發條件
    let trigger = null;
    const ma20 = ml ? r2(ml.ma20, d) : null;
    if (action === "觀望" || action === "持有") {
      const need = checks.filter((c) => !c.ok);
      if (below && ma20) trigger = `收盤站上月線 ${ma20}，且量比 ≥${th.volume_confirm} 才重新評估`;
      else if (need.length) trigger = `補足：${need.map((c) => c.label).join("、")}`;
    } else if (action === "買進" || action === "加碼") {
      trigger = `已符合；以現價 ${r2(i.close, d)} 附近為參考，不追高`;
    }
    if (trap && trigger) trigger += "；當沖比降到 40% 以下";

    const reason = `${facts(s, th).join("；")}。${why}。`;
    return {
      action, confidence, holding, reason, trigger,
      invalidate: isNum(inval) ? `跌破 ${r2(inval, d)} 失效（${i.sr ? `近 ${i.sr.days} 日支撐` : "支撐"}與 2×ATR 停損取較高者）` : null,
      checks, warnings, passed, total: checks.length,
    };
  }

  /** 整體看法：只做計數與排序，不臆測。 */
  function overview(stocks, holdings, th) {
    const valid = stocks.filter((s) => s.ind && isNum(s.ind.close));
    const adv = valid.map((s) => ({ s, a: advise(s, holdings[s.code], th) }));
    const above = valid.filter((s) => s.ind.month_line && s.ind.month_line.above).length;
    const traps = valid.filter((s) => s.chips && s.chips.trap && s.chips.trap.triggered);
    const hot = valid.filter((s) => isNum(s.ind.rsi14) && s.ind.rsi14 > 75);
    const urgent = adv.filter((x) => x.a.action === "賣出" || x.a.action === "減碼");
    const buys = adv.filter((x) => x.a.action === "買進" || x.a.action === "加碼");
    const near = adv.filter((x) => x.a.action === "觀望" && x.a.passed === x.a.total - 1);
    const name = (x) => `${x.s.name}（${x.s.code}）`;
    const lines = [];
    lines.push(`名單 ${valid.length} 檔中 ${above} 檔站上月線${above * 2 < valid.length ? "，多數在月線下，整體偏保守" : "，過半站上月線"}。`);
    if (urgent.length) lines.push(`優先處理持股：${urgent.map((x) => `${name(x)}${x.a.action}`).join("、")}。`);
    if (buys.length) lines.push(`符合買進標準：${buys.map(name).join("、")}。`);
    else lines.push("今天沒有完全符合買進標準的股票。");
    if (near.length) lines.push(`只差一項：${near.map((x) => `${name(x)}（${x.a.checks.find((c) => !c.ok).miss}）`).join("、")}。`);
    if (traps.length) lines.push(`${traps.length} 檔觸發假偏多警戒（${traps.map((s) => s.name).join("、")}），慎防隔天開高倒貨。`);
    if (hot.length) lines.push(`${hot.map((s) => s.name).join("、")} RSI 過熱，不追。`);
    return { text: lines.join(""), counts: { total: valid.length, above, traps: traps.length, buys: buys.length } };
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

  const api = { advise, overview, buyChecks, signalTags, stopLevels, digits };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Rules = api;
})(typeof window !== "undefined" ? window : globalThis);
