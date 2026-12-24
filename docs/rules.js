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

  /** 可調整的標準（回測分頁可以改；網站和模擬操盤用預設值）。量比門檻預設取 watchlist 的 volume_confirm。 */
  const DEFAULTS = {
    month_max: 8,        // 距月線上限 %
    rsi_lo: 50, rsi_hi: 70,
    chg5_max: 10,        // 近 5 日漲幅上限 %
    chip_min: 15,        // 籌碼分門檻
    vol_red: true,       // 爆大量（量比 ≥ volume_burst）要收紅K（收盤 > 開盤）才算數，爆量收黑可能是出貨
    fees: true,          // 計入券商手續費
    tax: true,           // 計入證券交易稅（賣出才收：個股 0.3%、ETF 0.1%）
    fee_discount: 2.8,   // 台股手續費折數：預設國泰網路下單 2.8 折（10＝不打折）
    fee_min: 1,          // 台股手續費每筆最低：國泰網路下單 1 元（很多券商是 20 元）
    us_fee_pct: 0,       // 美股每筆手續費 %（複委託可改成例如 0.25）
    use_ma: true, use_vol: true, use_rsi: true, use_chg5: true, use_chips: true,
    trial: true,         // 只差一項（且距月線那條有過）→ 試單
    hold_losers: false,  // true：虧損時不停損（不設第一段），只在保本以上才會出場
    max_loss_pct: 0,     // 單筆硬上限停損 %（0＝不設）；例如 10：最多賠 10% 就出場
    exec_at: "next_open", // 成交時點：next_open＝收盤判斷、隔天開盤成交（網站晚上才更新，實際也是隔天才下單）；close＝當天收盤
    mkt_filter: false,   // 大盤跌破月線時不開新倉（台股看富邦台50、美股看 VT；存股不受影響）
    cool_stock_days: 0,  // 單檔冷卻：虧損出場後 N 個交易日內不買回（0＝不設）
    cool_mkt_n: 2, cool_mkt_window: 5,   // 全場冷卻：N 個交易日內虧損出場達 cool_mkt_n 筆…
    cool_mkt_days: 0,    // …就暫停開新倉 N 個交易日（0＝不設；台股、美股分開算）
    stop_atr: 2,         // 第一段：進場價 − N×ATR
    be_atr: 2,           // 第二段：帳面獲利 ≥ N×ATR → 停損拉到成本
    tight_atr: 4,        // 第三段：帳面獲利 ≥ N×ATR …
    tight_month: 12,     // … 或距月線 > N%
    trail_atr: 1,        // 第三段：最高收盤 − N×ATR
    trail_ma5: true,     // 第三段：和五日線取較高
    take_atr: 2, take_rsi: 75,   // 減碼：漲到成本＋N×ATR 或 RSI > N
    add_atr: 1,          // 加碼：比上次買價高 N×ATR
    max_buys: MAX_BUYS,
  };
  /** 'YYYY-MM-DD' 是不是週六日（交易所不開，操盤手和回測都不在這天交易）。 */
  const isWeekend = (d) => { const k = new Date(d + "T00:00:00Z").getUTCDay(); return k === 0 || k === 6; };
  const params = (th, p) => ({ ...DEFAULTS, vol_min: th.volume_confirm, ...((th && th.params) || {}), ...(p || {}) });

  const isNum = (n) => typeof n === "number" && isFinite(n);
  const r2 = (n, d) => (isNum(n) ? n.toLocaleString("zh-TW", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—");
  const sg = (n, d = 1) => (isNum(n) ? `${n > 0 ? "+" : ""}${n.toFixed(d)}%` : "—");
  const digits = (s) => (s.market === "US" ? 2 : isNum(s.ind && s.ind.close) && s.ind.close >= 1000 ? 0 : 2);
  const currency = (s) => (s.market === "US" ? "US" : "TW");

  /** 買進標準逐項檢查。p：可調整的標準（見 DEFAULTS）。 */
  function buyChecks(s, th, p) {
    const P = params(th, p);
    const i = s.ind || {};
    const ml = i.month_line, ma = i.ma;
    const useChips = P.use_chips && s.chips && s.chips.applicable;
    const c = [];
    c.push({ key: "month", label: `站上月線且距月線 0～+${P.month_max}%`,
      ok: !!ml && ml.above && ml.dist_pct <= P.month_max,
      miss: !ml ? "月線資料不足" : !ml.above ? `仍在月線下（${sg(ml.dist_pct)}）` : `距月線 ${sg(ml.dist_pct)} 偏遠，不追高` });
    if (P.use_ma) c.push({ key: "ma", label: "均線多頭排列或剛轉強",
      ok: !!ma && (ma.state === "多頭排列" || ma.just_turned_bull),
      miss: ma && ma.state ? `均線${ma.state}` : "均線資料不足" });
    // 盤中：量比用「推估全天量」（目前累計量 ÷ 這個時間點通常已成交的比例）；沒有推估值就等收盤
    const est = s.volume_partial && P.intraday_est !== false && isNum(i.volume_ratio_est);
    const partial = s.volume_partial && !est;
    const vr = est ? i.volume_ratio_est : i.volume_ratio;
    const vtag = est ? "預估量比" : "量比";
    const burstVol = isNum(vr) && vr >= (th.volume_burst || 1.5);
    const blackK = P.vol_red && burstVol && i.red === false;   // 只看爆大量的日子；沒有開盤價資料時不擋
    if (P.use_vol) c.push({ key: "vol", label: P.vol_red ? `量比 ≥${P.vol_min}（爆大量要收紅K）` : `量比 ≥${P.vol_min}`,
      ok: !partial && isNum(vr) && vr >= P.vol_min && !blackK,
      miss: partial ? "盤中量未完整，收盤再確認量比"
        : !isNum(vr) ? "量比資料不足"
        : vr < P.vol_min ? `${vtag}僅 ${vr.toFixed(2)}`
        : `爆大量 ${vr.toFixed(2)} 倍但${est ? "目前是黑K" : "收黑K"}，可能是出貨` });
    if (P.use_rsi) c.push({ key: "rsi", label: `RSI ${P.rsi_lo}–${P.rsi_hi}`,
      ok: isNum(i.rsi14) && i.rsi14 >= P.rsi_lo && i.rsi14 <= P.rsi_hi,
      miss: !isNum(i.rsi14) ? "RSI 資料不足" : i.rsi14 > P.rsi_hi ? `RSI ${i.rsi14.toFixed(0)} 偏熱` : `RSI ${i.rsi14.toFixed(0)} 偏弱` });
    if (P.use_chg5) c.push({ key: "chg5", label: `近 5 日漲幅 ≤+${P.chg5_max}%`,
      ok: isNum(i.chg5_pct) && i.chg5_pct <= P.chg5_max,
      miss: isNum(i.chg5_pct) ? `近 5 日已漲 ${sg(i.chg5_pct)}，過於陡峭` : "近 5 日漲幅資料不足" });
    if (useChips) {
      const ch = s.chips;
      const trap = ch.trap && ch.trap.triggered;
      c.push({ key: "chips", label: `籌碼分 ≥+${P.chip_min} 且無假偏多`,
        ok: isNum(ch.total) && ch.total >= P.chip_min && !trap,
        miss: !isNum(ch.total) ? "籌碼資料不足" : trap ? "觸發假偏多警戒" : `籌碼僅 +${ch.total}/30` });
    }
    return c;
  }

  /** 一筆成交的手續費＋證交稅（賣出才有稅）。台股手續費 0.1425%×折數、每筆最低 fee_min 元，無條件捨去；
   *  證交稅：個股 0.3%、ETF 0.1%。美股：us_fee_pct%。 */
  function tradeCost(s, c, side, amount) {
    if (!c) return 0;
    if (currency(s) === "US") return c.fees ? (amount * (c.us_fee_pct || 0)) / 100 : 0;
    const fee = c.fees ? Math.max(c.fee_min, Math.floor((amount * 0.001425 * c.fee_discount) / 10)) : 0;
    const tax = c.tax !== false && side === "sell" ? Math.floor(amount * (s.type === "台股個股" ? 0.003 : 0.001)) : 0;
    return fee + tax;
  }

  /** 三段式停損停利線（只升不降）。回傳今天收盤後的新防守線與階段。 */
  function stopPlan(s, pos, P) {
    const i = s.ind, atr = i.atr14, close = i.close;
    const ma5 = i.ma && i.ma.ma5;
    const ml = i.month_line;
    let base = isNum(pos.stop) ? pos.stop : isNum(atr) ? pos.avg_cost - P.stop_atr * atr : null;
    if (P.hold_losers && (pos.stage || 1) < 2 && isNum(base) && base < pos.avg_cost) base = null;   // 不認賠：還沒到保本前沒有停損
    if (P.max_loss_pct > 0 && !P.hold_losers) {               // 單筆硬上限：最多賠 N%（ATR 停損比這個寬時用這條）
      const cap = pos.avg_cost * (1 - P.max_loss_pct / 100);
      base = isNum(base) ? Math.max(base, cap) : cap;
    }
    const peak = Math.max(isNum(pos.peak) ? pos.peak : pos.avg_cost, close);
    if (!isNum(atr)) return { cur: base, next: base, peak, stage: pos.stage || 1 };
    const profit = close - pos.avg_cost;
    let stage = pos.stage || 1;
    if (profit >= P.tight_atr * atr || (ml && isNum(ml.dist_pct) && ml.dist_pct > P.tight_month)) stage = 3;
    else if (profit >= P.be_atr * atr) stage = Math.max(stage, 2);
    let cand = -Infinity;
    if (stage >= 2) cand = pos.avg_cost;
    if (stage >= 3) cand = Math.max(cand, peak - P.trail_atr * atr, P.trail_ma5 && isNum(ma5) ? ma5 : -Infinity);
    const next = Math.max(isNum(base) ? base : -Infinity, cand);
    return { cur: base, next: isFinite(next) ? next : base, peak, stage };
  }
  /** 持股中的檢查清單（給個股卡片看）：每一項 hit＝條件已達到。順序同操盤手判斷順序：賣出 > 減碼 > 加碼。 */
  function holdChecks(s, pos, th, p) {
    if (!pos) return [];
    const P = params(th, p);
    const i = s.ind || {}, close = i.close, atr = i.atr14, d = digits(s);
    const core = s.style === "存股";
    const out = [];
    if (!core) {
      const plan = stopPlan(s, pos, P);
      const stage = pos.stage || 1;
      out.push({ key: "sell", act: "賣出",
        label: isNum(plan.cur) ? `收盤跌破防守線 ${r2(plan.cur, d)}（${STAGE_TXT[stage]}）` : P.hold_losers ? "虧損時不停損，到保本後才設防守線" : "防守線資料不足",
        hit: isNum(plan.cur) && close < plan.cur && pos.entry_date !== s.data_date,
        note: isNum(plan.cur) ? `收 ${r2(close, d)}，離防守線 ${sg((close / plan.cur - 1) * 100)}` : "" });
      if (isNum(atr)) {
        const next = stage < 2 ? `獲利到 ${r2(pos.avg_cost + P.be_atr * atr, d)} 拉到保本` : stage < 3 ? `獲利到 ${r2(pos.avg_cost + P.tight_atr * atr, d)} 或距月線 >+${P.tight_month}% 改成收緊` : "已在最緊的第三段，線只會往上";
        out.push({ key: "stage", act: "防守線", label: `下一段：${next}`, hit: false, info: true });
      }
    }
    const take = isNum(atr) ? pos.avg_cost + P.take_atr * atr : null;
    const lot = lotShares(s, "reduce");
    out.push({ key: "reduce", act: "減碼",
      label: `漲到成本＋${P.take_atr}×ATR${isNum(take) ? `＝${r2(take, d)}` : ""} 或 RSI>${P.take_rsi}，減 ${lot} 股`,
      hit: !pos.reduced && pos.shares > lot && ((isNum(take) && close >= take) || (isNum(i.rsi14) && i.rsi14 > P.take_rsi)),
      note: pos.reduced ? "這一輪已減碼過，下次加碼後才會再減" : pos.shares <= lot ? "部位太小，不再減碼" : `RSI ${isNum(i.rsi14) ? i.rsi14.toFixed(0) : "—"}` });
    const allBuy = buyChecks(s, th, P).every((c) => c.ok);
    const gap = isNum(atr) ? pos.last_buy_price + (core ? 0 : P.add_atr * atr) : null;
    const spaced = core ? isNum(atr) && Math.abs(close - pos.last_buy_price) >= atr : isNum(gap) && close >= gap;
    const maxed = !core && pos.buys >= P.max_buys;
    out.push({ key: "add", act: "加碼",
      label: core ? `再次符合全部買進標準，且和上次買價 ${r2(pos.last_buy_price, d)} 差 1×ATR 以上` :
        `再次符合全部買進標準，且漲到上次買價＋${P.add_atr}×ATR${isNum(gap) ? `＝${r2(gap, d)}` : ""}`,
      hit: allBuy && spaced && !maxed,
      note: maxed ? `已買 ${pos.buys} 次，到上限 ${P.max_buys} 次` : `買進標準${allBuy ? "全部符合" : "還沒全部符合"}${core ? "" : `・已買 ${pos.buys}/${P.max_buys} 次`}` });
    return out;
  }

  const STAGE_TXT = { 1: "第一段：進場價−2×ATR 硬停損", 2: "第二段：保本", 3: "第三段：急漲後收緊" };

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
      if (s.volume_partial) {
        out.push(isNum(i.volume_ratio_est)
          ? `預估量比 ${i.volume_ratio_est.toFixed(2)}（盤中累計 ${i.volume_ratio.toFixed(2)}，這時間通常已成交全天 ${Math.round((i.volume_frac || 0) * 100)}%）`
          : `量比 ${i.volume_ratio.toFixed(2)}（盤中累計）`);
      } else {
        const tag = i.volume_ratio >= th.volume_burst ? (i.red === false ? "（爆量收黑）" : "（爆大量）") : "";
        out.push(`量比 ${i.volume_ratio.toFixed(2)}${tag}`);
      }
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
  function trade(s, pos, th, p) {
    const P = params(th, p);
    const i = s.ind;
    const holding = !!(pos && pos.shares > 0);
    if (!i || !isNum(i.close)) {
      return { action: holding ? "續抱" : "觀望", confidence: "低", holding,
        reason: "行情資料不足，無法判斷，維持原狀。", trigger: null, invalidate: null,
        warnings: [], checks: [], passed: 0, total: 0, exec: null };
    }
    const d = digits(s);
    const close = i.close;
    const checks = buyChecks(s, th, P);
    const passed = checks.filter((c) => c.ok).length;
    const allBuy = passed === checks.length;
    const ma5 = i.ma && i.ma.ma5;
    const atr = i.atr14;
    const ml = i.month_line, ma = i.ma;
    const below = ml && !ml.above;
    const bear = ma && ma.state === "空頭排列";
    const trap = s.chips && s.chips.trap && s.chips.trap.triggered;
    const vrNow = s.volume_partial ? i.volume_ratio_est : i.volume_ratio;
    const burst = isNum(vrNow) && vrNow >= th.volume_burst && i.red !== false;
    const chipTotal = s.chips && isNum(s.chips.total) ? s.chips.total : null;
    const warnings = [];
    if (trap) warnings.push("假偏多警戒：留意隔天開高倒貨風險");
    if (isNum(i.rsi14) && i.rsi14 > 75) warnings.push(`RSI ${i.rsi14.toFixed(0)} 過熱`);

    let action, confidence, why, exec = null, trigger = null, invalidate = null, update = null;
    const monthOk = checks[0] && checks[0].ok;
    const trialOk = P.trial && !allBuy && monthOk && passed === checks.length - 1;
    const ma5Txt = isNum(ma5) ? r2(ma5, d) : null;

    const core = s.style === "存股";
    if (core) {
      // 存股：只加碼／減碼，不因五日線出場；加碼要和上次買價差 1×ATR 以上（漲或跌都算），沒有次數上限
      const take = holding && isNum(atr) ? pos.avg_cost + P.take_atr * atr : null;
      const hot = isNum(i.rsi14) && i.rsi14 > P.take_rsi;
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
      const take = isNum(atr) ? pos.avg_cost + P.take_atr * atr : null;
      const hot = isNum(i.rsi14) && i.rsi14 > P.take_rsi;
      const half = pos.shares > lotShares(s, "reduce") ? lotShares(s, "reduce") : 0;
      const plan = stopPlan(s, pos, P);
      const stopTxt = isNum(plan.cur) ? r2(plan.cur, d) : "—";
      if (isNum(plan.cur) && close < plan.cur && !entryDay) {
        action = "賣出"; confidence = "高";
        why = `收盤 ${r2(close, d)} 跌破防守線 ${stopTxt}（${STAGE_TXT[pos.stage || 1]}），全部出場`;
        exec = { type: "sell", shares: pos.shares };
      } else {
        update = { stop: plan.next, peak: plan.peak, stage: plan.stage };
        if (!pos.reduced && half >= 1 && ((isNum(take) && close >= take) || hot)) {
          action = "減碼"; confidence = "中";
          why = isNum(take) && close >= take
            ? `已漲到成本 ${r2(pos.avg_cost, d)}＋${P.take_atr}×ATR＝${r2(take, d)}，先減碼 ${half} 股落袋`
            : `RSI ${i.rsi14.toFixed(0)} 過熱，先減碼 ${half} 股`;
          exec = { type: "reduce", shares: half };
        } else if (pos.trial && allBuy && pos.buys < P.max_buys) {
          action = "加碼"; confidence = "中";
          why = `試單後轉為全部符合，補滿部位（第 ${pos.buys + 1} 次買進）`;
          exec = { type: "add", shares: lotShares(s, "add") };
        } else if (allBuy && pos.buys < P.max_buys && isNum(atr) && close >= pos.last_buy_price + P.add_atr * atr) {
          action = "加碼"; confidence = burst || (chipTotal !== null && chipTotal >= 20) ? "高" : "中";
          why = `再次符合全部買進標準，且比上次買價 ${r2(pos.last_buy_price, d)} 高 ${P.add_atr}×ATR 以上（第 ${pos.buys + 1} 次買進）`;
          exec = { type: "add", shares: lotShares(s, "add") };
        } else {
          action = "續抱";
          confidence = isNum(plan.next) && close < plan.next * 1.01 ? "低" : "中";
          why = entryDay ? "今天剛進場，明天起看防守線" : `在防守線 ${r2(plan.next, d)} 之上`;
        }
        if (isNum(plan.next)) trigger = `收盤跌破 ${r2(plan.next, d)} 就全部賣出（${STAGE_TXT[plan.stage]}，只升不降）`;
      }
      const pnl = (close / pos.avg_cost - 1) * 100;
      why += `。持有 ${pos.shares} 股、均價 ${r2(pos.avg_cost, d)}（${sg(pnl)}）${pos.trial ? "，目前是試單部位" : ""}`;
    } else if (allBuy && s.block_new) {
      action = "觀望"; confidence = "中";
      why = `買進標準全部符合，但${s.block_new}`;
    } else if (allBuy && P.mkt_filter && s.market_weak) {
      action = "觀望"; confidence = "中";
      why = `買進標準全部符合，但大盤（${currency(s) === "US" ? "VT" : "富邦台50"}）跌破月線，暫不開新倉`;
      trigger = "大盤站回月線、且仍全部符合才買進";
    } else if (allBuy) {
      action = "買進"; confidence = burst || (chipTotal !== null && chipTotal >= 20) ? "高" : "中";
      why = `符合全部買進標準，以收盤價買進 ${lotShares(s, "buy")} 股`;
      exec = { type: "buy", shares: lotShares(s, "buy") };
      if (isNum(atr)) trigger = `買進後收盤跌破 ${r2(close - P.stop_atr * atr, d)}（進場價−${P.stop_atr}×ATR）就賣出`;
    } else if (trialOk && !s.block_new && !(P.mkt_filter && s.market_weak)) {
      const miss = checks.find((c) => !c.ok);
      action = "試單"; confidence = "低";
      why = `只差一項（${miss.miss}），先輕倉試單 ${lotShares(s, "add")} 股，之後全部符合再補滿`;
      exec = { type: "buy", shares: lotShares(s, "add"), trial: true };
      if (isNum(atr)) trigger = `試單後收盤跌破 ${r2(close - P.stop_atr * atr, d)}（進場價−${P.stop_atr}×ATR）就賣出`;
    } else {
      action = "觀望";
      confidence = below || bear ? "高" : passed >= checks.length - 1 ? "低" : "中";
      why = `未符合：${checks.filter((c) => !c.ok).map((c) => c.miss).join("、")}`;
      const need = checks.filter((c) => !c.ok);
      if (below && ml) trigger = `收盤站上月線 ${r2(ml.ma20, d)}，且量比 ≥${P.vol_min} 才重新評估`;
      else if (!monthOk && ml && ml.above) trigger = `距月線拉回 +${P.month_max}% 以內才考慮`;
      else if (need.length) trigger = `補足：${need.map((c) => c.label).join("、")}`;
      if (trap && trigger) trigger += "；當沖比降到 40% 以下";
    }
    if (!core && below && chipTotal !== null && chipTotal >= 15 && action === "觀望") {
      warnings.push("籌碼分高但跌破月線，不能只靠籌碼轉買進");
    }
    return { action, confidence, holding, reason: `${facts(s, th).join("；")}。${why}。`, why,
      trigger, invalidate, warnings, checks, passed, total: checks.length, exec, update, stop_atr: P.stop_atr,
      costs: { fees: P.fees, tax: P.tax, fee_discount: P.fee_discount, fee_min: P.fee_min, us_fee_pct: P.us_fee_pct } };
  }

  function lotShares(s, kind) {
    return LOTS[currency(s)][kind === "buy" ? "buy" : "step"];
  }

  /** 把 exec 套到持倉上，回傳 {pos, record}。sim.js 和測試共用。 */
  function applyExec(pos, a, s) {
    const withUpd = (p) => (p && a.update ? { ...p, ...a.update } : p);
    if (!a.exec) return { pos: withUpd(pos), record: null };
    const price = s.ind.close, date = s.data_date, e = a.exec;
    const atr = s.ind.atr14;
    const base = { date, code: s.code, name: s.name, market: s.market, action: a.action, price, shares: e.shares, reason: a.why };
    const amount = price * e.shares;
    if (e.type === "buy" || e.type === "add") {
      const fee = tradeCost(s, a.costs, "buy", amount);
      const rec = fee ? { ...base, fee } : base;
      if (e.type === "buy") {
        const p = { shares: e.shares, avg_cost: price, buys: 1, last_buy_price: price, reduced: false,
          entry_date: date, invested: amount + fee, realized: -fee, trial: !!e.trial,
          stop: isNum(atr) ? price - (a.stop_atr || 2) * atr : null, peak: price, stage: 1 };
        return { pos: p, record: rec };
      }
      const shares = pos.shares + e.shares;
      const p = { ...pos, shares, avg_cost: (pos.avg_cost * pos.shares + amount) / shares,
        buys: pos.buys + 1, last_buy_price: price, reduced: false, trial: false,
        invested: pos.invested + amount + fee, realized: pos.realized - fee };
      return { pos: withUpd(p), record: rec };
    }
    const fee = tradeCost(s, a.costs, "sell", amount);
    const pnl = (price - pos.avg_cost) * e.shares - fee;   // 已扣賣出手續費與證交稅
    const rec = { ...base, pnl, ...(fee ? { fee } : {}) };
    if (e.type === "reduce") {
      const p = { ...pos, shares: pos.shares - e.shares, reduced: true, realized: pos.realized + pnl };
      return { pos: withUpd(p), record: rec };
    }
    // sell：整筆結束，算這一輪的總損益（含買進時付的手續費）
    const total = pos.realized + pnl;
    return { pos: null, record: { ...rec, round: { entry_date: pos.entry_date, exit_date: date,
      pnl: total, pct: (total / pos.invested) * 100 } } };
  }

  /** 開盤：成交前一天收盤後掛的單（沒有開盤價就用收盤價）。 */
  function fill(s, pos, pending) {
    const records = [];
    if (pending) {
      const px = isNum(s.ind.open) ? s.ind.open : s.ind.close;
      const sx = { ...s, ind: { ...s.ind, close: px, atr14: isNum(pending.atr) ? pending.atr : s.ind.atr14 } };
      const e = pending.exec.type === "sell" && pos ? { ...pending.exec, shares: pos.shares } : pending.exec;
      if (pos || e.type === "buy") {
        const r = applyExec(pos, { ...pending, exec: e, update: null }, sx);
        pos = r.pos;
        if (r.record) { r.record.decided = pending.decided; r.record.exec_at = "open"; records.push(r.record); }
      }
    }
    return { pos, records };
  }

  /** 收盤：判斷今天的動作；exec_at＝next_open 時掛單到下一個交易日，close 時當場成交。防守線更新當下生效。 */
  function decide(s, pos, th, p) {
    const P = params(th, p);
    const a = trade(s, pos, th, p);
    if (a.exec && P.exec_at !== "close") {
      pos = applyExec(pos, { ...a, exec: null }, s).pos;
      return { pos, records: [], a, pending: { decided: s.data_date, action: a.action, why: a.why, exec: a.exec,
        costs: a.costs, stop_atr: a.stop_atr, atr: s.ind.atr14 } };
    }
    const r = applyExec(pos, a, s);
    return { pos: r.pos, records: r.record ? [r.record] : [], a, pending: null };
  }

  /** 一檔股票走一個交易日（單檔測試用）：先 fill 再 decide。 */
  function step(s, pos, pending, th, p) {
    const f = fill(s, pos, pending);
    const d = decide(s, f.pos, th, p);
    return { pos: d.pos, pending: d.pending, records: f.records.concat(d.records), a: d.a };
  }

  /* ---------- 冷卻期（跨股票的煞車） ---------- */
  /** 往後數 n 個平日（週六日不算；國定假日不另外扣）。 */
  function addWeekdays(d, n) {
    const t = new Date(d + "T00:00:00Z");
    let k = 0;
    const dir = n < 0 ? -1 : 1;
    while (k < Math.abs(n)) { t.setUTCDate(t.getUTCDate() + dir); const w = t.getUTCDay(); if (w !== 0 && w !== 6) k++; }
    return t.toISOString().slice(0, 10);
  }
  const newGuard = () => ({ stockLoss: {}, losses: { TW: [], US: [] }, pause: { TW: null, US: null } });
  /** 今天這檔能不能開新倉；不能就回傳原因。 */
  function guardBlock(g, s, th, p) {
    if (!g) return null;
    const P = params(th, p), d = s.data_date, m = currency(s);
    const last = g.stockLoss[s.code];
    if (P.cool_stock_days > 0 && last && d >= last && d <= addWeekdays(last, P.cool_stock_days))
      return `${last.slice(5).replace("-", "/")} 才虧損出場，${P.cool_stock_days} 個交易日內不再買回`;
    if (P.cool_mkt_days > 0 && g.pause[m] && d <= g.pause[m])
      return `近期連續停損，${m === "US" ? "美股" : "台股"}暫停開新倉到 ${g.pause[m].slice(5).replace("-", "/")}`;
    return null;
  }
  /** 記錄一筆成交：虧損出場會觸發冷卻。 */
  function guardRecord(g, rec, th, p) {
    if (!g || rec.action !== "賣出" || !rec.round || rec.round.pnl >= 0) return;
    const P = params(th, p), m = rec.market === "US" ? "US" : "TW";
    g.stockLoss[rec.code] = rec.date;
    const from = addWeekdays(rec.date, -(P.cool_mkt_window - 1));
    g.losses[m] = g.losses[m].filter((d) => d >= from).concat(rec.date);
    if (P.cool_mkt_days > 0 && g.losses[m].length >= P.cool_mkt_n) {
      const until = addWeekdays(rec.date, P.cool_mkt_days);
      if (!g.pause[m] || until > g.pause[m]) g.pause[m] = until;
    }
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
    const near = by(["觀望", "試單"]).filter((x) => x.a.total && x.a.passed === x.a.total - 1);
    const lines = [];
    lines.push(`名單 ${valid.length} 檔中 ${above} 檔站上月線${above * 2 < valid.length ? "，多數在月線下，整體偏保守" : "，過半站上月線"}。`);
    lines.push(holding.length ? `操盤手持有 ${holding.length} 檔。` : "操盤手目前空手。");
    const sells = by(["賣出"]), reds = by(["減碼"]), adds = by(["加碼"]), buys = by(["買進"]), trials = by(["試單"]);
    if (sells.length) lines.push(`賣出：${sells.map(name).join("、")}。`);
    if (reds.length) lines.push(`減碼：${reds.map(name).join("、")}。`);
    if (adds.length) lines.push(`加碼：${adds.map(name).join("、")}。`);
    if (buys.length) lines.push(`買進：${buys.map(name).join("、")}。`);
    if (trials.length) lines.push(`試單：${trials.map(name).join("、")}。`);
    if (!buys.length && !trials.length) lines.push("今天沒有新的買進。");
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
    const vx = s.volume_partial ? i.volume_ratio_est : i.volume_ratio, pre = s.volume_partial ? "預估" : "";
    if (isNum(vx) && vx >= th.volume_burst)
      t.push({ cls: "warn", text: i.red === false ? `${pre}爆量收黑 ${vx.toFixed(1)} 倍，小心出貨` : `${pre}爆大量收紅 ${vx.toFixed(1)} 倍` });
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

  const api = { trade, advise: trade, applyExec, overview, buyChecks, signalTags, stopLevels, stopPlan, digits,
    lotShares, LOTS, MAX_BUYS, DEFAULTS, params, isWeekend, tradeCost, holdChecks, step, fill, decide,
    newGuard, guardBlock, guardRecord, addWeekdays };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Rules = api;
})(typeof window !== "undefined" ? window : globalThis);
