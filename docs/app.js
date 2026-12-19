"use strict";
/* 看盤前端：讀 data/watch.json 與 data/sim.json；操盤手規則在 rules.js。
 * 操盤手持股的新增／刪除：用存在這台裝置的 GitHub 金鑰改 config/watchlist.json，GitHub 收到後會自動重跑。 */

const NA = '<span class="muted">資料不足</span>';
const TKEY = "gh_token_v1";      // GitHub 金鑰，只存在這台裝置
const PKEY = "pending_ops_v1";   // 已送出、還沒反映到帳本的操作
let DATA = null;
const charts = new Map();
const open = new Set();
let filter = "all";
let sortBy = "default";
let showAllAdvice = false;
let SIM = null;   // 操盤手的帳本（docs/data/sim.json），沒有就是 null

/* ---------- 小工具 ---------- */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isNum = (n) => typeof n === "number" && isFinite(n);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
};
function fmt(n, d = 2) {
  if (!isNum(n)) return NA;
  return n.toLocaleString("zh-TW", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtPct(n, d = 2) {
  if (!isNum(n)) return NA;
  return `${n > 0 ? "+" : ""}${n.toFixed(d)}%`;
}
const dirCls = (n) => (!isNum(n) || n === 0 ? "" : n > 0 ? "up" : "down");
const arrow = (n) => (!isNum(n) || n === 0 ? "" : n > 0 ? "↗" : "↘");
const digits = (s) => Rules.digits(s);
const mktLabel = (s) => (s.market === "US" ? "美股" : s.market === "TPEx" ? "台股上櫃" : "台股上市");
const th = () => ({ volume_confirm: DATA.thresholds.volume_confirm, volume_burst: parseFloat(store.get("burst", DATA.thresholds.volume_burst)) });
// 「持股」指操盤手的持倉（大家看到的都一樣）
const simPos = (code) => (SIM && SIM.positions && SIM.positions[code]) || null;
const holds = (code) => !!simPos(code);

/** 這檔今天操盤手的動作：收盤後已經記帳的就用帳本上的；比帳本新的資料（盤中）用規則即時試算。 */
function actionFor(s) {
  const T = th();
  const pos = simPos(s.code);
  const fresh = Rules.trade(s, pos, T);
  const last = SIM && SIM.last && SIM.last[s.code];
  if (last && last.date === s.data_date) {
    return { ...fresh, action: last.action, confidence: last.confidence, reason: last.reason,
      trigger: last.trigger, warnings: last.warnings || [], holding: !!pos || last.action === "賣出", preview: false };
  }
  return { ...fresh, preview: s.data_kind === "盤中" ? "盤中試算，收盤才成交" : SIM ? "尚未記帳" : null };
}

function dataLabel(s, short) {
  if (!s.data_date) return "無資料";
  const d = short ? s.data_date.slice(5).replace("-", "/") : s.data_date;
  if (s.data_kind === "盤中") return `${d} ${s.data_time ? s.data_time.slice(11, 16) : ""} 盤中`;
  return `${d} 收盤`;
}

/* ---------- 主題 ---------- */
function applyTheme(t) {
  const theme = t || "dark";
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#0e0f11" : "#f4f3ef";
  for (const code of open) drawChart(code);
}
$("#btn-theme").onclick = () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  store.set("theme", next);
  applyTheme(next);
};
applyTheme(store.get("theme", "dark"));

/* ---------- 今日操作建議 ---------- */
function renderAdvice() {
  const T = th();
  const stocks = DATA.stocks.filter((s) => s.ind);
  const items = stocks.map((s) => ({ s, a: actionFor(s) }));
  const ov = Rules.overview(items);
  const rank = { 賣出: 0, 減碼: 1, 買進: 2, 加碼: 2, 續抱: 3, 觀望: 4 };
  items.sort((x, y) => rank[x.a.action] - rank[y.a.action]); // 需要動作的排前面，同級維持名單順序
  const chipDates = [...new Set(stocks.map((s) => s.chips && s.chips.date).filter(Boolean))].sort();
  const twDate = stocks.filter((s) => s.market !== "US").map((s) => s.data_date).sort().pop();
  const usDate = stocks.filter((s) => s.market === "US").map((s) => s.data_date).sort().pop();
  const shown = showAllAdvice ? items : items.slice(0, 5);
  const g = DATA.generated_at;
  $("#advice").hidden = false;
  $("#advice").innerHTML = `
    <h2><span class="ico">✦</span>今日操作建議</h2>
    <p class="sub xs muted">網站本身就是操盤手：固定規則、以收盤價模擬成交（股癌話題尚未加入）</p>
    <p class="xs muted" style="margin:6px 0 0">${g.slice(5, 10).replace("-", "/")} ${g.slice(11, 16)} 產生・行情 台股 ${esc(twDate || "—")}${usDate ? `、美股 ${esc(usDate)}` : ""}・籌碼資料 ${esc(chipDates.pop() || "—")}</p>
    <div class="overview">${esc(ov.text)}</div>
    ${shown.map(({ s, a }) => adviceCard(s, a)).join("")}
    ${items.length > 5 ? `<button class="more" id="btn-more">${showAllAdvice ? "收合" : `展開其餘 ${items.length - 5} 檔`}</button>` : ""}`;
  const more = $("#btn-more");
  if (more) more.onclick = () => { showAllAdvice = !showAllAdvice; renderAdvice(); };
  $("#advice").querySelectorAll(".adv").forEach((el) => (el.onclick = () => openCard(el.dataset.code)));
}

function adviceCard(s, a) {
  return `<div class="adv" data-code="${esc(s.code)}">
    <div class="adv-head"><span class="act act-${a.action}">${a.action}</span>
      <span class="adv-name">${esc(s.name)}</span><span class="adv-code">${esc(s.code)}</span>
      <span class="adv-meta">${s.style === "存股" ? "存股・" : ""}${a.action === "賣出" ? "今天出場" : a.action === "買進" ? "今天進場" : a.holding ? "操盤手持有" : "空手"}・信心${a.confidence}</span>${a.preview ? `<span class="preview">${esc(a.preview)}</span>` : ""}</div>
    <p>${esc(a.reason)}</p>
    ${a.warnings.map((w) => `<div class="w">⚠ ${esc(w)}</div>`).join("")}
    ${a.trigger || a.invalidate ? `<p class="when">${a.trigger ? `觸發：${esc(a.trigger)}` : ""}${a.trigger && a.invalidate ? "；" : ""}${a.invalidate ? esc(a.invalidate) : ""}</p>` : ""}
  </div>`;
}

/* ---------- 今日訊號 ---------- */
function renderSignals() {
  const T = th();
  const rows = DATA.stocks.map((s) => ({ s, t: Rules.signalTags(s, T) })).filter((x) => x.t.length);
  $("#signals").hidden = !rows.length;
  if (!rows.length) return;
  $("#signals").innerHTML = `<h2>今日訊號</h2>` + rows.map(({ s, t }) => {
    const i = s.ind, d = digits(s);
    return `<div class="sig" data-code="${esc(s.code)}">
      <div class="sig-l"><span class="sig-name">${esc(s.name)}</span><span class="sig-code">${esc(s.code)}</span>
        <div class="tags">${t.map((x) => `<span class="tag ${x.cls}">${esc(x.text)}</span>`).join("")}</div></div>
      <div class="sig-r"><span class="${dirCls(i.change_pct)}">${fmt(i.close, d)}</span>
        <div class="chg ${dirCls(i.change_pct)}">${fmtPct(i.change_pct)}</div></div></div>`;
  }).join("");
  $("#signals").querySelectorAll(".sig").forEach((el) => (el.onclick = () => openCard(el.dataset.code)));
}

/* ---------- 名單 ---------- */
function visibleStocks() {
  let list = DATA.stocks.slice();
  if (filter === "hold") list = list.filter((s) => holds(s.code));
  if (filter === "track") list = list.filter((s) => !holds(s.code));
  if (filter === "tw") list = list.filter((s) => s.market !== "US");
  if (filter === "us") list = list.filter((s) => s.market === "US");
  const key = {
    chg: (s) => s.ind && s.ind.change_pct,
    dist: (s) => s.ind && s.ind.month_line && s.ind.month_line.dist_pct,
    chips: (s) => s.chips && s.chips.total,
    vol: (s) => s.ind && s.ind.volume_ratio,
  }[sortBy];
  if (key) list.sort((a, b) => (isNum(key(b)) ? key(b) : -1e9) - (isNum(key(a)) ? key(a) : -1e9));
  return list;
}

function renderList() {
  for (const [, c] of charts) c.remove();
  charts.clear();
  const T = th();
  const list = visibleStocks();
  $("#list-title").textContent = `追蹤名單（${DATA.stocks.length}）`;
  if (!list.length) {
    $("#list").innerHTML = `<div class="empty">${filter === "hold" ? "操盤手目前空手。" : "沒有符合的股票"}</div>`;
    return;
  }
  $("#list").innerHTML = list.map((s) => stockCard(s, actionFor(s), T)).join("");
  $("#list").querySelectorAll(".card").forEach((el) => {
    const code = el.dataset.code;
    el.querySelector(".card-sum").onclick = () => toggle(code);
    el.querySelector(".chev").onclick = () => toggle(code);
    if (open.has(code)) fillBody(code);
  });
}

function stockCard(s, a, T) {
  const i = s.ind, d = digits(s);
  const ml = i && i.month_line;
  const c = s.chips;
  const badges = [];
  if (s.type.includes("ETF")) badges.push(`<span class="badge">ETF</span>`);
  if (i) badges.push(`<span class="act act-${a.action}">${a.action}</span>`);
  if (holds(s.code)) badges.push(`<span class="badge">操盤手持有</span>`);
  const tags = Rules.signalTags(s, T).map((x) => `<span class="tag ${x.cls}">${esc(x.text)}</span>`).join("");
  let chipTxt = "";
  if (c && !c.applicable) chipTxt = `<span>籌碼面不適用</span>`;
  else if (c && isNum(c.total)) chipTxt = `<span>籌碼 <b>+${c.total}/30</b>${c.capped ? "（封頂）" : ""}${(c.insufficient || []).length ? `・缺 ${c.insufficient.length} 項` : ""}</span>`;
  else if (c) chipTxt = `<span>籌碼 資料不足</span>`;
  const prevClose = i && s.bars.length >= 2 ? s.bars[s.bars.length - 2].close : null;
  const absChg = i && isNum(prevClose) ? i.close - prevClose : null;
  return `<div class="card" data-code="${esc(s.code)}" id="card-${esc(s.code)}">
    <div class="card-sum">
      <div class="card-l">
        <div class="card-title"><span class="card-name">${esc(s.name)}</span><span class="card-code">${esc(s.code)}</span><span class="mkt">${mktLabel(s)}</span></div>
        <div class="card-badges">${badges.join("")}</div>
        <div class="card-line">${ml ? `<span>月線 <b class="${dirCls(ml.dist_pct)}">${fmtPct(ml.dist_pct)}</b></span>` : `<span>月線 ${NA}</span>`}${chipTxt}</div>
        ${tags ? `<div class="tags">${tags}</div>` : ""}
        ${s.error ? `<div class="err">⚠ ${esc(s.error)}</div>` : ""}
      </div>
      <div class="card-r">
        <div class="price ${dirCls(i && i.change_pct)}">${i ? fmt(i.close, d) : NA}</div>
        <div class="chg ${dirCls(absChg)}">${i ? `${arrow(absChg)}${isNum(absChg) ? (absChg > 0 ? "+" : "") + absChg.toFixed(2) : ""} ${fmtPct(i.change_pct)}` : ""}</div>
        <div class="date">${esc(dataLabel(s, true))}</div>
      </div>
    </div>
    <div class="chev">${open.has(s.code) ? "︿" : "﹀"}</div>
    <div class="card-body" ${open.has(s.code) ? "" : "hidden"}></div>
  </div>`;
}

function toggle(code) {
  if (open.has(code)) {
    open.delete(code);
    const c = charts.get(code); if (c) { c.remove(); charts.delete(code); }
  } else open.add(code);
  const el = document.getElementById("card-" + code);
  el.querySelector(".card-body").hidden = !open.has(code);
  el.querySelector(".chev").textContent = open.has(code) ? "︿" : "﹀";
  if (open.has(code)) fillBody(code);
}

function openCard(code) {
  if (!visibleStocks().some((s) => s.code === code)) {
    filter = "all";
    document.querySelectorAll("#filters button").forEach((b) => b.classList.toggle("on", b.dataset.f === "all"));
    renderList();
  }
  if (!open.has(code)) toggle(code);
  document.getElementById("card-" + code).scrollIntoView({ behavior: "smooth", block: "start" });
}

/* ---------- 展開內容 ---------- */
function fillBody(code) {
  const s = DATA.stocks.find((x) => x.code === code);
  const el = document.getElementById("card-" + code).querySelector(".card-body");
  const a = actionFor(s);
  const i = s.ind, d = digits(s);
  const ml = i && i.month_line, ma = i && i.ma, sr = i && i.sr;
  const last = s.bars.length ? s.bars[s.bars.length - 1] : null;
  const avg20 = i && isNum(i.volume_ratio) && i.volume_ratio > 0 && last ? last.volume / i.volume_ratio : null;
  const u = s.volume_unit || "";
  el.innerHTML = `
    <div class="legend"><span>K 線</span><span class="lg ma5">5 日</span><span class="lg ma10">10 日</span><span class="lg ma20">20 日（月線）</span><span class="lg sr">支撐／壓力</span></div>
    <div class="chart" id="chart-${esc(code)}"></div>
    <div class="chart-note">${sr ? `支撐／壓力為近 ${sr.days} 個交易日的最低／最高價（支撐 ${fmt(sr.support, d)}・壓力 ${fmt(sr.resistance, d)}）；下方為成交量。` : ""}</div>
    <div class="grid2">
      <div><div class="k">月線（20 日均價）</div><div class="v">${ml ? fmt(ml.ma20, d) : NA}</div></div>
      <div><div class="k">距月線</div><div class="v ${ml ? dirCls(ml.dist_pct) : ""}">${ml ? fmtPct(ml.dist_pct) + (ml.just_reclaimed ? " 剛站回" : ml.just_broke ? " 剛跌破" : "") : NA}</div></div>
      <div><div class="k">成交量${s.volume_partial ? "（盤中累計）" : ""}</div><div class="v">${last ? fmt(last.volume, 0) + " " + u : NA}</div></div>
      <div><div class="k">20 日均量／量比</div><div class="v">${isNum(avg20) ? `${fmt(avg20, 0)} ${u}・${i.volume_ratio.toFixed(2)} 倍` : NA}</div></div>
      <div><div class="k">均線排列</div><div class="v">${ma && ma.state ? ma.state + (ma.just_turned_bull ? "（剛轉強）" : "") : NA}</div></div>
      <div><div class="k">RSI(14)</div><div class="v">${i && isNum(i.rsi14) ? `${i.rsi14.toFixed(1)}・${i.rsi_label}` : NA}</div></div>
      <div><div class="k">近 5 日</div><div class="v ${dirCls(i && i.chg5_pct)}">${i ? fmtPct(i.chg5_pct, 1) : NA}</div></div>
      <div><div class="k">近 20 日</div><div class="v ${dirCls(i && i.chg20_pct)}">${i ? fmtPct(i.chg20_pct, 1) : NA}</div></div>
    </div>
    ${checksBox({ ...a, _code: code })}
    ${chipBox(s)}
    ${atrBox(s, {})}
    <div class="meta-row"><span>資料 ${esc(dataLabel(s))}・${esc(s.source || "")}</span></div>`;
  drawChart(code);
}

function checksBox(a) {
  if (!a.checks.length) return "";
  const code = a._code;
  const p = code ? simPos(code) : null;
  const posLine = p ? `<p class="sm" style="margin:2px 0 6px">操盤手持有 ${fmt(p.shares, 0)} 股，均價 ${fmt(p.avg_cost, 2)}，${p.entry_date} 進場（第 ${p.buys} 次買進${p.reduced ? "，已減碼" : ""}）</p>` : "";
  return `<div class="box"><h3>操盤手：<span class="act act-${a.action}">${a.action}</span> <span class="xs muted">信心${a.confidence}・買進標準 ${a.passed}/${a.total}</span>${a.preview ? `<span class="preview">${esc(a.preview)}</span>` : ""}</h3>${posLine}
    <ul class="checks">${a.checks.map((c) => `<li class="${c.ok ? "ok" : "no"}">${c.ok ? "✓" : "✗"} ${esc(c.label)}${c.ok ? "" : `<span class="xs">（${esc(c.miss)}）</span>`}</li>`).join("")}</ul>
    ${a.trigger ? `<p class="xs muted" style="margin:6px 0 0">觸發：${esc(a.trigger)}</p>` : ""}
    ${a.invalidate ? `<p class="xs muted" style="margin:2px 0 0">${esc(a.invalidate)}</p>` : ""}</div>`;
}

function smaSeries(bars, n) {
  const out = [];
  let sum = 0;
  bars.forEach((b, i) => {
    sum += b.close;
    if (i >= n) sum -= bars[i - n].close;
    if (i >= n - 1) out.push({ time: b.date, value: sum / n });
  });
  return out;
}

function drawChart(code) {
  const s = DATA && DATA.stocks.find((x) => x.code === code);
  const box = document.getElementById("chart-" + code);
  if (!box) return;
  const old = charts.get(code); if (old) { old.remove(); charts.delete(code); }
  if (!s || !s.bars.length) { box.innerHTML = `<div class="empty">資料不足，無法畫 K 線</div>`; return; }
  box.innerHTML = "";
  const css = getComputedStyle(document.documentElement);
  const v = (k) => css.getPropertyValue(k).trim();
  const chart = LightweightCharts.createChart(box, {
    autoSize: true,
    layout: { background: { color: v("--card2") }, textColor: v("--muted"), fontSize: 11 },
    grid: { vertLines: { color: v("--line") }, horzLines: { color: v("--line") } },
    rightPriceScale: { borderColor: v("--line") },
    timeScale: { borderColor: v("--line"), rightOffset: 3 },
    localization: { locale: "zh-TW" },
    handleScroll: { vertTouchDrag: false },
  });
  charts.set(code, chart);
  const up = v("--up"), down = v("--down");
  const prec = digits(s);
  const candles = chart.addCandlestickSeries({
    upColor: up, downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down,
    priceFormat: { type: "price", precision: prec, minMove: prec === 0 ? 1 : 0.01 },
  });
  candles.setData(s.bars.map((b) => ({ time: b.date, open: b.open, high: b.high, low: b.low, close: b.close })));
  const vol = chart.addHistogramSeries({ priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  candles.priceScale().applyOptions({ scaleMargins: { top: 0.06, bottom: 0.24 } });
  vol.setData(s.bars.map((b, i) => ({ time: b.date, value: b.volume, color: (i && b.close < s.bars[i - 1].close ? down : up) + "66" })));
  for (const [n, color] of [[5, "#e0a100"], [10, "#3a8bd9"], [20, "#b04fd1"]]) {
    const ma = chart.addLineSeries({ color, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    ma.setData(smaSeries(s.bars, n));
  }
  const sr = s.ind && s.ind.sr;
  if (sr) {
    candles.createPriceLine({ price: sr.support, color: v("--muted"), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "支撐" });
    candles.createPriceLine({ price: sr.resistance, color: v("--muted"), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "壓力" });
  }
  chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, s.bars.length - 75), to: s.bars.length + 2 });
}

function chipBox(s) {
  const c = s.chips;
  if (!c) return "";
  if (!c.applicable) return `<div class="box"><h3>籌碼面</h3><p class="sm muted" style="margin:0">${esc(c.reason || "籌碼面不適用")}，不扣分；總評只看技術面。</p></div>`;
  if (!isNum(c.total) && !c.components) return `<div class="box"><h3>籌碼面（滿分 +30）</h3><p style="margin:0">${NA}${c.note ? `：${esc(c.note)}` : ""}</p></div>`;
  const rows = c.components.map((x) => {
    const dateNote = x.date && x.date.length === 10 && x.date !== c.date ? `<span class="muted">（資料日 ${esc(x.date)}）</span>` : "";
    const flags = (x.flags || []).map((f) => `<div class="xs warn">${esc(f)}</div>`).join("");
    const rule = x.rule && x.score ? `${esc(x.rule)}：` : "";
    return `<div class="chip-row ${x.insufficient ? "na" : ""}">
      <div class="chip-head"><span>${esc(x.name)}</span><span class="chip-score ${x.score ? "up" : "muted"}">${x.insufficient ? "資料不足" : `+${x.score}`} / ${x.max}</span></div>
      <div class="xs muted">${rule}${esc(x.evidence || "")} ${dateNote}</div>${flags}</div>`;
  }).join("");
  const t = c.trap || {};
  const dtLine = isNum(t.daytrade_ratio) ? `當沖比 ${t.daytrade_ratio.toFixed(1)}%${t.level ? `（${t.level}）` : ""}` : "當沖比 資料不足";
  const warns = (c.warnings || []).filter((w) => !w.startsWith("當沖比")).map((w) => `<div class="alert">${esc(w)}</div>`).join("");
  return `<div class="box"><h3>籌碼面（滿分 +30）</h3>
    <div class="chip-total">${isNum(c.total) ? `<span class="big2 ${c.total >= 15 ? "up" : ""}">+${c.total}</span><span class="muted"> / 30</span>` : `<span class="big2 muted">資料不足</span>`}
      ${c.capped ? `<span class="xs warn">　原始 +${c.raw_total}，因假偏多封頂</span>` : ""}</div>
    <div class="xs muted">籌碼資料日 ${esc(c.date)}（前一交易日收盤後公布，非盤中籌碼）・千張大戶為週資料</div>
    ${rows}
    <div class="chip-row"><div class="chip-head"><span>假偏多檢查</span><span class="${t.triggered ? "warn" : "muted"}">${t.triggered ? "觸發" : "未觸發"}</span></div>
      <div class="xs muted">${dtLine}</div></div>
    ${warns}</div>`;
}

function atrBox(s, h) {
  const i = s.ind;
  if (!i || !isNum(i.atr14) || !isNum(i.close)) return `<div class="box"><h3>ATR 波動與停損停利</h3>${NA}</div>`;
  const d = digits(s);
  const lv = Rules.stopLevels(s, h);
  const alerts = [];
  if (lv.hasCost && i.close < lv.stop) alerts.push(`<div class="alert">已跌破停損價 ${fmt(lv.stop, d)}</div>`);
  if (isNum(lv.trail) && i.close < lv.trail) alerts.push(`<div class="alert">現價已跌破移動停利線（試算）${fmt(lv.trail, d)}</div>`);
  if (lv.hasCost && i.close >= lv.take) alerts.push(`<div class="alert good">已到停利參考 ${fmt(lv.take, d)}：可分批停利，或把停損上移到成本</div>`);
  let volNote = "";
  if (isNum(i.atr_pct_rank60)) {
    const r = i.atr_pct_rank60;
    if (r >= 80) volNote = `目前波動在近 60 日偏高（百分位 ${r.toFixed(0)}）：正常震盪大、停損距離放寬，部位宜縮小。`;
    else if (r <= 25 && isNum(i.volume_ratio) && i.volume_ratio >= DATA.thresholds.volume_confirm && !s.volume_partial)
      volNote = `波動在近 60 日低檔（百分位 ${r.toFixed(0)}）且量能放大：可能是突破前兆。`;
    else volNote = `ATR% 位於近 60 日百分位 ${r.toFixed(0)}。`;
  }
  return `<div class="box"><h3>ATR 波動 <span class="xs muted">ATR(14) ${fmt(i.atr14, d === 0 ? 1 : 2)}・ATR% ${fmt(i.atr_pct, 2)}%・2×ATR ${fmt(lv.atr2, d === 0 ? 1 : 2)}（${fmt((lv.atr2 / i.close) * 100, 1)}%）</span></h3>
    <dl class="kv">
      <dt>${lv.hasCost ? "停損價（成本−2×ATR）" : "參考停損（最新價−2×ATR）"}</dt><dd class="down">${fmt(lv.stop, d)}</dd>
      <dt>${lv.hasCost ? "停利參考（成本＋2×ATR）" : "參考停利（最新價＋2×ATR）"}</dt><dd class="up">${fmt(lv.take, d)}</dd>
      <dt>移動停利線（近 20 日最高收盤−2×ATR）</dt><dd>${isNum(lv.trail) ? fmt(lv.trail, d) : NA}</dd>
    </dl>
    <p class="xs muted" style="margin:6px 0 0">ATR 是波動幅度，不是方向。${volNote}</p>
    ${alerts.join("")}</div>`;
}

/* ---------- 評分標準 ---------- */
function standardsText() {
  const t = th(), r = DATA.chip_rules || {};
  return [
    ["一、技術面", [
      "月線＝20 日均線；標示站上／跌破與距月線 %，剛站回、剛跌破特別標記。",
      "均線 5／10／20 日：5>10>20 為多頭排列，反之空頭排列。",
      `量比＝今日量 ÷ 前 20 日均量；≥${t.volume_confirm} 算量能確認，≥${t.volume_burst} 標爆大量。`,
      "RSI(14)：50–70 健康；70 以上偏熱宜等回測；>75 過熱。",
      `支撐／壓力：近 ${DATA.thresholds.sr_days ?? 10} 個交易日最低／最高價。`,
    ]],
    ["二、籌碼面（滿分 +30，只評台股個股）", [
      "法人最高 +15：外資＋投信同日買超 +15；否則單一法人連買 3 天以上 +10；否則單一法人買超 +8。",
      `融資減肥 +6：連續 5 日融資餘額累計減少 ${r.margin_drop_pct ?? 3}% 以上、至少 3 天減少，且同期股價橫盤或微漲（股價大跌造成的減少視為斷頭，不給分）。`,
      "千張大戶 +4：千張以上大戶持股比例較前一週上升（週資料）。",
      `空方撤退 +5：借券賣出餘額連續減少 2 天以上且累計降幅 ≥${r.sbl_drop_pct ?? 2}%。`,
      `假偏多封頂：當沖比 >${r.daytrade_warn ?? 40}%（>${r.daytrade_strong ?? 50}% 強警戒）或疑似外資隔日沖時，籌碼總分最多 +${r.cap_score ?? 5}，並提醒隔天開高倒貨風險。`,
      "ETF 與美股籌碼面不適用，不扣分。抓不到的項目顯示資料不足、給 0 分。",
    ]],
    ["三、操盤手規則（固定規則，非 AI 判斷）", [
      "空手時，買進標準全部符合才「買進」（台股 1 張、美股 2 股），以當天收盤價成交：站上月線且距月線 0～+8%、均線多頭排列或剛轉強、量比達門檻、RSI 50–70、近 5 日漲幅 ≤+10%、籌碼分 ≥+15 且無假偏多（ETF／美股免看籌碼）。不符合就「觀望」，並列出差哪幾項。",
      "跌破月線的股票不會因為籌碼分高就變成買進。",
      "持股中，依序判斷：① 收盤跌破五日線 →「賣出」全部（買進當天不判斷）；② 漲到均價＋2×ATR 或 RSI>75 →「減碼」（台股半張、美股 1 股），下次加碼前不再減碼；③ 再次符合全部買進標準、且比上次買價高 1×ATR 以上 →「加碼」（台股半張、美股 1 股），最多買 3 次；④ 其餘「續抱」。",
      "賣出後回到空手，重新從「觀望」開始判斷。",
      "存股（富邦台50、VT）：長期儲蓄用，不做短線，只有加碼和減碼。符合全部買進標準、且和上次買價差 1×ATR 以上就加碼半張／1 股（沒有次數上限）；漲到均價＋2×ATR 或 RSI>75 減碼半張／1 股；跌破五日線不賣。",
      "只用收盤資料成交；盤中看到的動作是試算，收盤才算數。",
    ]],
    ["四、ATR 停損停利", [
      "停損＝買進價−2×ATR(14)；停利參考＝買進價＋2×ATR(14)；移動停利線＝近 20 日最高收盤價−2×ATR。",
      "沒填成本時以最新價試算，標示「參考」。ATR 是波動幅度，不是方向。",
    ]],
  ];
}

function renderStandards() {
  const secs = standardsText();
  $("#standards").innerHTML = `<h2><span class="ico">▤</span>評分標準</h2>
    <p class="sub xs muted">網站實際使用的規則</p>
    ${secs.map(([h, items]) => `<h3>${esc(h)}</h3><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`).join("")}
    <div class="std-actions"><button id="btn-copy-std" class="pill-btn">⧉ 複製標準文字</button></div>
    <p class="xs muted">只有規則，不含股數、成本或損益，可以直接傳給朋友。追蹤參考，非投資建議。</p>`;
  $("#btn-copy-std").onclick = async () => {
    const text = secs.map(([h, items]) => `${h}\n${items.map((x) => `・${x}`).join("\n")}`).join("\n\n") + "\n\n追蹤參考，非投資建議。";
    try { await navigator.clipboard.writeText(text); $("#btn-copy-std").textContent = "✓ 已複製"; }
    catch { prompt("複製下面的文字", text); }
  };
}

/* ---------- 其他 ---------- */
function renderHeader() {
  const g = DATA.generated_at;
  $("#gen").textContent = `資料產生於 ${g.slice(0, 10)} ${g.slice(11, 16)}（台北）・各股行情時點見卡片`;
  const bad = DATA.status.filter((x) => !x.ok);
  $("#status").innerHTML = bad.length
    ? `<div class="banner">⚠ 這次有 ${bad.length} 項資料沒抓到：${bad.map((x) => esc(x.source)).join("、")}。相關數字顯示上次成功的資料或「資料不足」，下次排程會再試。
        <details><summary class="xs">技術細節</summary><div class="xs muted">${bad.map((x) => `${esc(x.source)}：${esc(x.detail)}`).join("<br>")}</div></details></div>`
    : "";
  // 新增股票：打開 GitHub 上的名單檔編輯頁
  const owner = location.hostname.split(".")[0];
  const repo = location.pathname.split("/").filter(Boolean)[0];
  if (location.hostname.endsWith("github.io") && repo) {
    $("#btn-add").href = `https://github.com/${owner}/${repo}/edit/main/config/watchlist.json`;
    $("#btn-add").title = "在 GitHub 編輯名單，存檔後會自動重跑";
  } else $("#btn-add").hidden = true;
}

/* ---------- 模擬操盤 ---------- */
function money(n, cur) {
  if (!isNum(n)) return NA;
  const v = Math.round(n);
  return `${v > 0 ? "+" : ""}${v.toLocaleString("zh-TW")} ${cur === "US" ? "USD" : "元"}`;
}

function renderSim() {
  const el = $("#sim");
  if (!SIM) {
    el.innerHTML = `<h2>模擬操盤</h2><div class="empty">還沒有模擬紀錄。下一次排程跑完後會自動回測最近 8 個交易日並開始記帳。</div>
      <div class="sec-head"><span></span><button class="pill-btn" id="btn-addpos">＋ 新增持股</button></div>${manageBox()}
      <details class="xs muted" style="margin-top:10px"><summary>管理設定（GitHub 金鑰）</summary>${tokenBox()}</details>`;
    wireManage(); return;
  }
  const st = SIM.stats, cur = st.currency;
  const names = Object.fromEntries(DATA.stocks.map((s) => [s.code, s]));
  const pos = Object.entries(SIM.positions);
  const firstDate = SIM.trades.length ? SIM.trades[0].date : null;
  const btDates = Object.values((SIM.backtest && SIM.backtest.until) || {});
  const statCard = (k, v, sub, cls = "") => `<div class="stat"><div class="k">${k}</div><div class="v ${cls}">${v}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>`;
  const rows = pos.map(([code, p]) => {
    const s = names[code] || { name: code, market: "TWSE", ind: null };
    const c = s.ind && s.ind.close;
    const pct = isNum(c) ? (c / p.avg_cost - 1) * 100 : null;
    const d = s.ind ? digits(s) : 2;
    return `<tr><td><b>${esc(s.name)}</b>${s.style === "存股" ? ` <span class="tag">存股</span>` : ""}<div class="xs muted">${esc(code)}・${esc(p.entry_date)} 進場</div></td>
      <td class="r">${s.market === "US" ? `${fmt(p.shares, 0)} 股` : `${fmt(p.shares / 1000, p.shares % 1000 ? 1 : 0)} 張`}<div class="xs muted">買 ${p.buys} 次${p.reduced ? "・已減碼" : ""}</div></td>
      <td class="r">${fmt(p.avg_cost, d)}<div class="xs muted">現 ${isNum(c) ? fmt(c, d) : "—"}</div></td>
      <td class="r ${dirCls(pct)}">${fmtPct(pct, 1)}</td>
      <td class="r"><button class="ghost sm del" data-del="${esc(code)}" aria-label="刪除 ${esc(s.name)} 的持倉">刪除</button></td></tr>`;
  }).join("");
  const trades = SIM.trades.slice().reverse().map((t) => {
    const d = t.market === "US" ? 2 : t.price >= 1000 ? 0 : 2;
    return `<div class="trade"><div class="trade-top"><span><span class="act act-${t.action}">${t.action}</span> <b>${esc(t.name)}</b> <span class="xs muted">${esc(t.code)}</span>${t.manual ? `<span class="bt">補登</span>` : t.backtest ? `<span class="bt">回測</span>` : ""}</span>
      <span class="xs muted">${esc(t.date)}</span></div>
      <div class="sm num">${fmt(t.shares, 0)} 股 @ ${fmt(t.price, d)}${isNum(t.pnl) ? `　<span class="${dirCls(t.pnl)}">${money(t.pnl, t.market === "US" ? "US" : "TW")}</span>` : ""}${t.round ? `　<span class="xs ${dirCls(t.round.pct)}">這一輪 ${fmtPct(t.round.pct, 1)}</span>` : ""}</div>
      <div class="why">${esc(t.reason || "")}</div></div>`;
  }).join("");
  el.innerHTML = `<h2><span class="ico">◎</span>模擬操盤</h2>
    <p class="sub xs muted">網站依「評分標準」的操盤手規則自動下單，全部以收盤價模擬成交，沒有手續費與稅。${btDates.length ? `一開始用最近 8 個交易日回測（到 ${esc(btDates.sort().pop())}），之後每天收盤自動記帳。` : ""}</p>
    <div class="stat-grid">
      ${statCard("台股已實現", money(cur.TW.realized, "TW"), `未實現 ${money(cur.TW.unrealized, "TW")}`, dirCls(cur.TW.realized))}
      ${statCard("美股已實現", money(cur.US.realized, "US"), `未實現 ${money(cur.US.unrealized, "US")}`, dirCls(cur.US.realized))}
      ${statCard("勝率", st.win_rate === null ? "—" : `${st.win_rate.toFixed(0)}%`, `已完成 ${st.rounds} 輪，賺 ${st.wins} 輪`)}
      ${statCard("平均每輪報酬", st.avg_round_pct === null ? "—" : fmtPct(st.avg_round_pct, 1), `共 ${st.trades} 筆交易${firstDate ? `，從 ${esc(firstDate)} 起` : ""}`, dirCls(st.avg_round_pct))}
    </div>
    <div class="sec-head" style="margin-top:16px"><h3 style="margin:0">目前持倉（${pos.length}）</h3><button class="pill-btn" id="btn-addpos">＋ 新增持股</button></div>
    ${manageBox()}
    ${pos.length ? `<table class="tbl"><thead><tr><th>股票</th><th class="r">數量</th><th class="r">均價</th><th class="r">報酬</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="muted sm">空手中。</p>`}
    <h3 style="margin:16px 0 0">交易紀錄</h3>
    ${trades || `<p class="muted sm">還沒有交易。名單裡沒有股票符合全部買進標準時，操盤手就會一直觀望。</p>`}
    <p class="xs muted" style="margin-top:14px">樣本很少時勝率沒有參考價值。追蹤參考，非投資建議。</p>
    <details class="xs muted" style="margin-top:10px"><summary>管理設定（GitHub 金鑰）</summary>${tokenBox()}</details>`;
  wireManage();
}

/* ---------- 操盤手持股管理：改 GitHub 上的 config/watchlist.json ---------- */
function repoInfo() {
  const owner = location.hostname.split(".")[0];
  const repo = location.pathname.split("/").filter(Boolean)[0];
  return location.hostname.endsWith("github.io") && repo ? { owner, repo } : null;
}
const taipeiToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const loadPending = () => store.get(PKEY, []);

/** 已經反映到帳本的待處理操作就清掉。 */
function prunePending() {
  const applied = (SIM && SIM.manual_applied) || [];
  const left = loadPending().filter((p) => (p.kind === "undo" ? applied.includes(p.id) : !applied.includes(p.id)));
  store.set(PKEY, left);
  return left;
}

function manageBox() {
  const opts = DATA.stocks.map((s) => `<option value="${esc(s.code)}">${esc(s.name)}（${esc(s.code)}）</option>`).join("");
  const pend = prunePending();
  return `${pend.length ? `<div class="pending">${pend.map((p) => `<div>⏳ ${esc(p.text)}：已送出，GitHub 跑完（約 3～6 分鐘）後重新整理就會看到</div>`).join("")}</div>` : ""}
    <div class="box add-form" id="add-form" hidden>
      <div class="form-grid">
        <label class="full">股票<select id="f-code">${opts}</select></label>
        <label>買進價<input id="f-price" type="number" inputmode="decimal" min="0" step="any" placeholder="必填"></label>
        <label><span id="f-qty-label">數量（張）</span><input id="f-units" type="number" inputmode="decimal" min="0" step="0.5" value="1"></label>
        <div class="fl">模式
          <span class="seg"><label><input type="radio" name="f-style" value="一般" checked> 一般</label><label><input type="radio" name="f-style" value="存股"> 存股（只加減碼）</label></span></div>
        <label class="full">買進日<input id="f-date" type="date" value="${taipeiToday()}"></label>
      </div>
      <p class="xs muted" id="f-unit-note" style="margin:6px 0 0"></p>
      <p class="xs" id="f-msg" style="margin:6px 0 0"></p>
      <div class="row-end"><button class="ghost" id="f-cancel">取消</button><button id="f-save">新增</button></div>
    </div>`;
}

function tokenBox() {
  const has = !!store.get(TKEY, "");
  return `<div style="margin-top:8px">
    <p style="margin:0 0 6px">新增、刪除持股需要 GitHub 金鑰，只存在這台裝置。朋友沒有金鑰就只能看。${has ? "<b>這台裝置已設定。</b>" : ""}</p>
    <p style="margin:0 0 6px">到 GitHub → Settings → Developer settings → Fine-grained tokens 建立，Repository access 只選這個 repo，Permissions 的 Contents 設 Read and write。</p>
    <div class="row-end" style="justify-content:flex-start"><input id="tok" type="password" autocomplete="off" placeholder="貼上 github_pat_…" style="flex:1">
    <button id="tok-save">儲存</button>${has ? `<button class="ghost" id="tok-clear">清除</button>` : ""}</div>
    <p id="tok-msg" style="margin:6px 0 0"></p></div>`;
}

async function editConfig(mutate, message) {
  const tok = store.get(TKEY, "");
  const ri = repoInfo();
  if (!ri) throw new Error("只有放在 GitHub Pages 上的網站才能新增或刪除");
  if (!tok) throw new Error("NO_TOKEN");
  const url = `https://api.github.com/repos/${ri.owner}/${ri.repo}/contents/config/watchlist.json`;
  const headers = { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const why = (st) => st === 401 ? "金鑰錯誤或已過期，請到「管理設定」重新貼上"
    : st === 403 || st === 404 ? "金鑰沒有這個 repo 的 Contents 寫入權限"
    : st === 409 || st === 422 ? "剛好有其他更新同時進來，請再按一次" : `GitHub 回應 ${st}`;
  const r = await fetch(url + "?ref=main", { headers, cache: "no-store" });
  if (!r.ok) throw new Error(why(r.status));
  const j = await r.json();
  const bin = atob(j.content.replace(/\n/g, ""));
  const cfg = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
  mutate(cfg);
  const bytes = new TextEncoder().encode(JSON.stringify(cfg, null, 2) + "\n");
  let b = ""; for (const x of bytes) b += String.fromCharCode(x);
  const w = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ message, content: btoa(b), sha: j.sha, branch: "main" }) });
  if (!w.ok) throw new Error(why(w.status));
}

function addPending(p) { const l = loadPending(); l.push(p); store.set(PKEY, l); }
function needToken(msgEl, e) {
  if (e.message !== "NO_TOKEN") { msgEl.className = "xs down"; msgEl.textContent = e.message; return; }
  msgEl.className = "xs warn"; msgEl.textContent = "這台裝置還沒設定 GitHub 金鑰，請到最下面「管理設定」貼上。";
  const d = document.querySelector("#sim details"); if (d) { d.open = true; d.scrollIntoView({ behavior: "smooth" }); }
}

function wireManage() {
  const form = $("#add-form");
  const btn = $("#btn-addpos");
  if (btn && form) btn.onclick = () => { form.hidden = !form.hidden; syncForm(); };
  const syncForm = () => {
    const s = DATA.stocks.find((x) => x.code === $("#f-code").value);
    if (!s) return;
    const style = s.style === "存股" ? "存股" : "一般";
    form.querySelector(`input[name=f-style][value=${style}]`).checked = true;
    if (s.ind && isNum(s.ind.close) && !$("#f-price").value) $("#f-price").placeholder = `最近收盤 ${s.ind.close}`;
    const us = s.market === "US";
    $("#f-qty-label").textContent = us ? "數量（股）" : "數量（張）";
    $("#f-units").step = us ? "1" : "0.5";
    $("#f-units").value = us ? "2" : "1";
    $("#f-unit-note").textContent = us ? "預設買 2 股；之後加碼、減碼每次 1 股。" : "預設買 1 張（1,000 股）；之後加碼、減碼每次半張。";
  };
  if (form) {
    $("#f-code").onchange = () => { $("#f-price").value = ""; syncForm(); };
    $("#f-cancel").onclick = () => (form.hidden = true);
    $("#f-save").onclick = async () => {
      const msg = $("#f-msg");
      const code = $("#f-code").value, price = parseFloat($("#f-price").value);
      const style = form.querySelector("input[name=f-style]:checked").value, date = $("#f-date").value || taipeiToday();
      if (!(price > 0)) { msg.className = "xs down"; msg.textContent = "請填買進價"; return; }
      const s = DATA.stocks.find((x) => x.code === code);
      const qty = parseFloat($("#f-units").value);
      const shares = Math.round(s.market === "US" ? qty : qty * 1000);
      const qtyTxt = s.market === "US" ? `${shares} 股` : `${qty} 張`;
      if (!(shares >= 1)) { msg.className = "xs down"; msg.textContent = "數量要大於 0"; return; }
      const id = `m-${Date.now().toString(36)}`;
      msg.className = "xs muted"; msg.textContent = "送出中…";
      try {
        await editConfig((cfg) => {
          cfg.trader_manual = cfg.trader_manual || [];
          cfg.trader_manual.push({ id, op: "add", code, date, price, shares });
          const st = cfg.stocks.find((x) => x.code === code);
          if (st) { if (style === "存股") st.style = "存股"; else delete st.style; }
        }, `操盤手新增持股：${s.name} ${price} × ${qtyTxt}（${style}）`);
        addPending({ id, kind: "add", text: `新增 ${s.name} ${price} × ${qtyTxt}（${style}）` });
        renderSim();
      } catch (e) { needToken(msg, e); }
    };
  }
  document.querySelectorAll("#sim [data-del]").forEach((b) => (b.onclick = async () => {
    const code = b.dataset.del, s = DATA.stocks.find((x) => x.code === code) || { name: code };
    const p = simPos(code);
    if (!confirm(`刪除操盤手的 ${s.name} 持倉？這一輪的紀錄會一起刪掉。`)) return;
    b.disabled = true; b.textContent = "送出中…";
    const id = `r-${Date.now().toString(36)}`;
    let undo = null;
    try {
      await editConfig((cfg) => {
        cfg.trader_manual = cfg.trader_manual || [];
        const k = p && p.manual_id ? cfg.trader_manual.findIndex((m) => m.id === p.manual_id) : -1;
        if (k >= 0) { undo = p.manual_id; cfg.trader_manual.splice(k, 1); }
        else cfg.trader_manual.push({ id, op: "remove", code, date: taipeiToday() });
      }, `操盤手刪除持倉：${s.name}`);
      addPending(undo ? { id: undo, kind: "undo", text: `刪除 ${s.name}` } : { id, kind: "remove", text: `刪除 ${s.name}` });
      renderSim();
    } catch (e) {
      b.disabled = false; b.textContent = "刪除";
      const m = document.createElement("p"); b.closest("table").after(m); needToken(m, e);
    }
  }));
  const ts = $("#tok-save");
  if (ts) ts.onclick = () => {
    const v = $("#tok").value.trim();
    if (!/^(github_pat_|ghp_)/.test(v)) { $("#tok-msg").className = "xs down"; $("#tok-msg").textContent = "看起來不是 GitHub 金鑰（應該是 github_pat_ 開頭）"; return; }
    store.set(TKEY, v); renderSim(); $("#sim details").open = true;
  };
  const tc = $("#tok-clear");
  if (tc) tc.onclick = () => { localStorage.removeItem(TKEY); renderSim(); };
}

document.querySelectorAll("#tabs button").forEach((b) => (b.onclick = () => {
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x === b));
  const sim = b.dataset.tab === "sim";
  $("#view-watch").hidden = sim;
  $("#view-sim").hidden = !sim;
  if (sim) renderSim();
  window.scrollTo(0, 0);
}));

function renderAll() {
  renderAdvice();
  renderSignals();
  renderList();
}

document.querySelectorAll("#filters button").forEach((b) => (b.onclick = () => {
  filter = b.dataset.f;
  document.querySelectorAll("#filters button").forEach((x) => x.classList.toggle("on", x === b));
  renderList();
}));
$("#sel-sort").onchange = (e) => { sortBy = e.target.value; renderList(); };
$("#sel-burst").onchange = (e) => { store.set("burst", parseFloat(e.target.value)); renderStandards(); renderAll(); };

async function load() {
  try {
    const r = await fetch("data/watch.json?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    DATA = await r.json();
    try {
      const rs = await fetch("data/sim.json?t=" + Date.now(), { cache: "no-store" });
      SIM = rs.ok ? await rs.json() : null;
    } catch { SIM = null; }
  } catch {
    $("#list").innerHTML = `<div class="empty">還沒有資料。<br>第一次排程跑完（或在 GitHub 手動執行一次）後就會出現。</div>`;
    return;
  }
  const burst = parseFloat(store.get("burst", DATA.thresholds.volume_burst));
  const sel = $("#sel-burst");
  let opt = [...sel.options].find((o) => parseFloat(o.value) === burst);
  if (!opt) { opt = new Option(String(burst), String(burst)); sel.add(opt); }
  sel.value = opt.value;
  renderHeader();
  renderStandards();
  renderAll();
  const m = location.hash.match(/^#s\/(.+)$/);
  if (m) openCard(decodeURIComponent(m[1]));
}
load();
