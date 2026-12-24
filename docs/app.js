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
const th = () => ({ volume_confirm: DATA.thresholds.volume_confirm, volume_burst: parseFloat(store.get("burst", DATA.thresholds.volume_burst)),
  params: DATA.thresholds.params || {} });   // params：config 的 trader_params（試單、收紅K、手續費…）
// 「持股」指操盤手的持倉（大家看到的都一樣）
const simPos = (code) => (SIM && SIM.positions && SIM.positions[code]) || null;
const holds = (code) => !!simPos(code);

/** 這檔今天操盤手的動作：收盤後已經記帳的就用帳本上的；比帳本新的資料（盤中）用規則即時試算。 */
const WD = ["日", "一", "二", "三", "四", "五", "六"];
const dayTxt = (d) => `${d.slice(5).replace("-", "/")}（${WD[new Date(d + "T00:00:00Z").getUTCDay()]}）`;
const tpeNow = () => new Date(Date.now() + 8 * 3600e3);   // UTC 欄位＝台北時間
const TRADE_ACTS = new Set(["買進", "試單", "加碼", "減碼", "賣出"]);

/** 這個收盤日的動作還算不算「今天」：台股＝台北當天；美股＝收盤後到台北隔天 21:30（下一個美股開盤前）。 */
function actionIsToday(s) {
  const now = tpeNow(), today = now.toISOString().slice(0, 10);
  if (s.market !== "US") return s.data_date === today;
  const end = new Date(new Date(s.data_date + "T00:00:00Z").getTime() + 45.5 * 3600e3);
  return today >= s.data_date && now < end;
}

/** 大盤是否跌破月線（台股看富邦台50、美股看 VT），給操盤手的大盤濾網用。 */
function marketWeak(s) {
  const P = Rules.params(th());
  const idx = DATA.stocks.find((x) => x.code === (s.market === "US" ? P.mkt_us || "VT" : P.mkt_tw || "006208"));
  const ml = idx && idx.ind && idx.ind.month_line;
  return !!(ml && !ml.above);
}

// 美股資料是否落後：紐約時間收盤（16:00）後還停在前一個交易日（不含假日判斷，休市日也可能出現）
function usLagging(s) {
  if (!s || s.market !== "US" || !s.data_date) return false;
  const ny = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const d = new Date(ny);
  if (ny.getHours() < 16) d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  const want = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return s.data_date < want;
}

function actionFor(s) {
  const T = th();
  const pos = simPos(s.code);
  const fresh = Rules.trade({ ...s, market_weak: marketWeak(s) }, pos, T);
  const last = SIM && SIM.last && SIM.last[s.code];
  if (last && last.date === s.data_date) {
    const rec = { ...fresh, action: last.action, confidence: last.confidence, reason: last.reason,
      trigger: last.trigger, warnings: last.warnings || [], holding: !!pos || last.action === "賣出", preview: false };
    const filled = (last.filled || []).filter(Boolean);
    if (last.intraday) {
      // 台股盤中更新：有動作就已經用當時價格成交
      const hm = (last.time || "").slice(11, 16);
      return { ...rec, holding: !!pos || filled.includes("賣出"),
        preview: filled.length ? `今天盤中${hm ? ` ${hm}` : ""} 已${filled.join("、")}` : `盤中 ${hm} 判斷，收盤後再確認一次` };
    }
    if (last.pending) {
      // 收盤判斷、下個交易日開盤才成交
      const lag = usLagging(s) ? "；美股最新一天的資料還沒抓到，下次更新補上" : "";
      return { ...rec, holding: !!pos, pendingTxt: last.pending,
        preview: `${dayTxt(last.date)}收盤決定${last.pending}，下個交易日開盤成交（還沒成交，持股先留著${lag}）${filled.length ? `；開盤已${filled.join("、")}` : ""}` };
    }
    if (filled.length) {
      return { ...rec, holding: !!pos, preview: `${actionIsToday(s) ? "今天" : dayTxt(last.date)}開盤已${filled.join("、")}` };
    }
    if (TRADE_ACTS.has(last.action) && !actionIsToday(s)) {
      // 那天已經成交過了：之後（含週末、網頁重新整理）只顯示現在的狀態，不再重複出現買賣
      const done = `${dayTxt(last.date)}已${last.action}`;
      return { ...rec, action: pos ? "續抱" : "觀望", holding: !!pos, exec: null, preview: done,
        trigger: pos ? (fresh.action === "續抱" ? fresh.trigger : last.trigger) : null };
    }
    return rec;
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
  const rank = { 賣出: 0, 減碼: 1, 買進: 2, 加碼: 2, 試單: 2, 續抱: 3, 觀望: 4 };
  items.sort((x, y) => rank[x.a.action] - rank[y.a.action]); // 需要動作的排前面，同級維持名單順序
  const chipDates = [...new Set(stocks.map((s) => s.chips && s.chips.date).filter(Boolean))].sort();
  const twDate = stocks.filter((s) => s.market !== "US").map((s) => s.data_date).sort().pop();
  const usDate = stocks.filter((s) => s.market === "US").map((s) => s.data_date).sort().pop();
  const shown = showAllAdvice ? items : items.slice(0, 5);
  const g = DATA.generated_at;
  $("#advice").hidden = false;
  $("#advice").innerHTML = `
    <h2><span class="ico">✦</span>今日操作建議</h2>
    <p class="sub xs muted">網站本身就是操盤手：固定規則；台股盤中更新時當場成交、收盤後更新的隔天開盤成交，一檔一天最多成交一次（股癌話題尚未加入）</p>
    ${pauseNote()}
    ${Rules.isWeekend(tpeNow().toISOString().slice(0, 10)) ? `<p class="xs warn" style="margin:6px 0 0">週末休市，操盤手不交易。下面是 ${esc(dayTxt(twDate || g.slice(0, 10)))}收盤後的持股狀態。</p>` : ""}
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
      <span class="adv-meta">${s.style === "存股" ? "存股・" : ""}${a.pendingTxt ? (a.holding ? "操盤手持有・已掛單" : "已掛單") : a.action === "賣出" ? "今天出場" : a.action === "買進" ? "今天進場" : a.action === "試單" ? "今天試單" : a.holding ? "操盤手持有" : "空手"}・信心${a.confidence}</span>${a.preview ? `<span class="preview">${esc(a.preview)}</span>` : ""}</div>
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
    <div class="chart-range" data-code="${esc(code)}">${[["6m", "半年"], ["1y", "1 年"], ["3y", "3 年"]].map(([k, t]) => `<button class="ghost sm${(chartRange.get(code) || "6m") === k ? " on" : ""}" data-range="${k}">${t}</button>`).join("")}</div>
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
  const posLine = p ? `<p class="sm" style="margin:2px 0 6px">操盤手持有 ${p.shares >= 1000 && !/^[A-Z]/.test(code) ? `${fmt(p.shares / 1000, p.shares % 1000 ? 1 : 0)} 張` : `${fmt(p.shares, 0)} 股`}，均價 ${fmt(p.avg_cost, 2)}，${p.entry_date} 進場（第 ${p.buys} 次買進${p.reduced ? "，已減碼" : ""}）</p>` : "";
  const s = code ? DATA.stocks.find((x) => x.code === code) : null;
  const hc = p && s ? Rules.holdChecks(s, p, th()) : [];
  const holdList = hc.length ? `<p class="xs muted" style="margin:8px 0 2px">持股中要看的（● 已達到）</p>
    <ul class="checks hold">${hc.map((c) => `<li class="${c.info ? "info" : c.hit ? "hit" : "wait"}">${c.info ? "↗" : c.hit ? "●" : "○"} <b>${c.act}</b>：${esc(c.label)}${c.note ? `<span class="xs">（${esc(c.note)}）</span>` : ""}</li>`).join("")}</ul>` : "";
  return `<div class="box"><h3>操盤手：<span class="act act-${a.action}">${a.action}</span> <span class="xs muted">信心${a.confidence}・買進標準 ${a.passed}/${a.total}</span>${a.preview ? `<span class="preview">${esc(a.preview)}</span>` : ""}</h3>${posLine}
    ${holdList}
    ${p ? `<p class="xs muted" style="margin:8px 0 2px">買進標準（加碼也要全部符合）</p>` : ""}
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

const chartRange = new Map();   // code → "6m" | "1y" | "3y"
const longBars = new Map();     // code → 近三年日K（第一次選 1 年／3 年時才載入）

async function loadLongBars(code) {
  if (longBars.has(code)) return longBars.get(code);
  const r = await fetch(`data/bars/${encodeURIComponent(code)}.json?t=${DATA.generated_at}`);
  if (!r.ok) throw new Error(r.status);
  const bars = (await r.json()).bars;
  longBars.set(code, bars);
  return bars;
}

/** 依選的區間拿 K 棒：半年用 watch.json 裡的；1 年／3 年用長資料，最後補上盤中暫定 K 棒。 */
async function barsFor(s, range) {
  if (range === "6m") return s.bars;
  const long = await loadLongBars(s.code);
  const last = long.length ? long[long.length - 1].date : "";
  const extra = s.bars.filter((b) => b.date > last);
  return long.slice(range === "1y" ? -250 : -750).concat(extra);
}

function wireChartRange(code) {
  const el = document.querySelector(`.chart-range[data-code="${CSS.escape(code)}"]`);
  if (!el) return;
  el.querySelectorAll("button").forEach((b) => (b.onclick = (e) => {
    e.stopPropagation();
    chartRange.set(code, b.dataset.range);
    el.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    drawChart(code);
  }));
}

async function drawChart(code) {
  const s = DATA && DATA.stocks.find((x) => x.code === code);
  const box = document.getElementById("chart-" + code);
  if (!box) return;
  wireChartRange(code);
  const range = chartRange.get(code) || "6m";
  if (!s || !s.bars.length) { box.innerHTML = `<div class="empty">資料不足，無法畫 K 線</div>`; return; }
  let bars;
  try { bars = await barsFor(s, range); }   // 先載資料，舊圖留著，版面才不會跳
  catch { bars = null; }
  if (!document.getElementById("chart-" + code) || (chartRange.get(code) || "6m") !== range) return;   // 等資料時卡片被收起或又換了區間
  const old = charts.get(code); if (old) { old.remove(); charts.delete(code); }
  if (!bars) { box.innerHTML = `<div class="empty">長期 K 線還沒產生（下次 GitHub 跑完就有），先看半年。</div>`; return; }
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
  candles.setData(bars.map((b) => ({ time: b.date, open: b.open, high: b.high, low: b.low, close: b.close })));
  const vol = chart.addHistogramSeries({ priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  candles.priceScale().applyOptions({ scaleMargins: { top: 0.06, bottom: 0.24 } });
  vol.setData(bars.map((b, i) => ({ time: b.date, value: b.volume, color: (i && b.close < bars[i - 1].close ? down : up) + "66" })));
  for (const [n, color] of [[5, "#e0a100"], [10, "#3a8bd9"], [20, "#b04fd1"]]) {
    const ma = chart.addLineSeries({ color, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    ma.setData(smaSeries(bars, n));
  }
  const sr = s.ind && s.ind.sr;
  if (sr) {
    candles.createPriceLine({ price: sr.support, color: v("--muted"), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "支撐" });
    candles.createPriceLine({ price: sr.resistance, color: v("--muted"), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "壓力" });
  }
  if (range === "6m") chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, bars.length - 75), to: bars.length + 2 });
  else chart.timeScale().fitContent();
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
  return `<div class="box"><h3>ATR 波動（參考） <span class="xs muted">ATR(14) ${fmt(i.atr14, d === 0 ? 1 : 2)}・ATR% ${fmt(i.atr_pct, 2)}%・2×ATR ${fmt(lv.atr2, d === 0 ? 1 : 2)}（${fmt((lv.atr2 / i.close) * 100, 1)}%）</span></h3><p class="xs muted" style="margin:0 0 6px">以最新價試算的波動參考；操盤手的出場看上面的「防守線」。</p>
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
  const P = Rules.params(t);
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
    ["三、買進（空手時）", [
      `買進標準：站上月線且距月線 0～+${P.month_max}%、均線多頭排列或剛轉強、量比 ≥${P.vol_min}${P.vol_red ? "（爆大量要收紅K，收黑可能是出貨）" : ""}、RSI ${P.rsi_lo}–${P.rsi_hi}、近 5 日漲幅 ≤+${P.chg5_max}%、籌碼分 ≥+${P.chip_min} 且無假偏多（ETF／美股免看籌碼）。`,
      `全部符合 →「買進」台股 1 張、美股 2 股。${P.exec_at === "close" ? "以當天收盤價成交。" : "成交時點看網站什麼時候更新：台股盤中更新（早上、中午）出現的動作，用當時價格成交，量比改看「預估全天量」；收盤後（晚上）更新出現的，下一個交易日開盤成交。美股都是收盤後判斷、下一個交易日開盤成交。"}${P.mkt_filter ? "大盤跌破月線時（台股看富邦台50、美股看 VT）不開新倉，已經抱著的照常管理。" : ""}${P.trial ? `只差一項、而且距月線那條有過 →「試單」半張／1 股，之後全部符合再補滿。` : "不做試單：沒全部符合就「觀望」。"}`,
      "跌破月線的股票不會因為籌碼分高就變成買進。週六日不交易，一檔一天最多成交一次。",
    ]],
    ["四、賣出（防守線，只升不降）", [
      P.hold_losers ? `虧損時不停損：還沒賺到 ${P.be_atr}×ATR 以前不設防守線。` : `① 剛進場：守「進場價−${P.stop_atr}×ATR」${P.max_loss_pct > 0 ? `，但最多只賠 ${P.max_loss_pct}%（兩者取較高的那條）` : ""}。`,
      `② 帳面獲利 ≥${P.be_atr}×ATR：防守線拉到成本（保本）。`,
      `③ 帳面獲利 ≥${P.tight_atr}×ATR 或距月線 >+${P.tight_month}%：改守「最高收盤−${P.trail_atr}×ATR」${P.trail_ma5 ? "和「五日線」兩者較高" : ""}。`,
      ...(P.cool_stock_days > 0 || P.cool_mkt_days > 0 ? [`冷卻期：${P.cool_stock_days > 0 ? `虧損出場的股票 ${P.cool_stock_days} 個交易日內不買回` : ""}${P.cool_stock_days > 0 && P.cool_mkt_days > 0 ? "；" : ""}${P.cool_mkt_days > 0 ? `${P.cool_mkt_window} 個交易日內虧損出場達 ${P.cool_mkt_n} 筆，就暫停開新倉 ${P.cool_mkt_days} 個交易日（台股、美股分開算，已經抱著的照常管理）` : ""}。`] : []),
      `跌破防守線 →「賣出」全部（買進當天不判斷）：台股盤中更新時價格已經在防守線下，就用當時價格賣；收盤後才發現的，下一個交易日開盤賣。賣出後回到空手，重新從「觀望」開始。開盤跳空時，實際成交價可能比防守線低。`,
    ]],
    ["五、加碼與減碼（持股中，沒跌破防守線時）", [
      `減碼：漲到均價＋${P.take_atr}×ATR 或 RSI>${P.take_rsi} → 賣台股半張、美股 1 股；這一輪減過就不再減，直到下次加碼。部位不大於減碼量時不減。`,
      `加碼：再次符合全部買進標準，且比上次買價高 ${P.add_atr}×ATR 以上 → 買台股半張、美股 1 股，一輪最多買 ${P.max_buys} 次（含第一次）。`,
      "判斷順序：賣出 > 減碼 > 加碼 > 續抱。",
      "存股（富邦台50、VT）：不設防守線、不會整筆賣掉；符合全部買進標準且和上次買價差 1×ATR 以上就加碼，減碼條件同上。",
    ]],
    ["六、交易成本", [
      P.fees ? `手續費：成交金額 × 0.1425% × ${P.fee_discount} 折，元以下捨去，每筆最低 ${P.fee_min} 元（預設國泰網路下單）。` : "手續費：不計。",
      P.tax ? "證交稅：賣出時收，個股 0.3%、ETF 0.1%。" : "證交稅：不計。",
      "一檔一天最多成交一次（開盤成交前一晚的掛單不算）。防守線只在收盤時更新。回測沒有盤中資料，一律用「收盤判斷、隔天開盤成交」計算。卡片上的「ATR 參考價位」只是參考，操盤手以上面的防守線為準。",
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
    return `<tr><td><b>${esc(s.name)}</b>${s.style === "存股" ? ` <span class="tag">存股</span>` : p.trial ? ` <span class="tag">試單</span>` : ""}<div class="xs muted">${esc(code)}・${esc(p.entry_date)} 進場</div></td>
      <td class="r">${s.market === "US" ? `${fmt(p.shares, 0)} 股` : `${fmt(p.shares / 1000, p.shares % 1000 ? 1 : 0)} 張`}<div class="xs muted">買 ${p.buys} 次${p.reduced ? "・已減碼" : ""}</div></td>
      <td class="r">${fmt(p.avg_cost, d)}<div class="xs muted">現 ${isNum(c) ? fmt(c, d) : "—"}</div>${s.style !== "存股" && isNum(p.stop) ? `<div class="xs muted">守 ${fmt(p.stop, d)}・${p.stage === 3 ? "收緊" : p.stage === 2 ? "保本" : "停損"}</div>` : ""}</td>
      <td class="r ${dirCls(pct)}">${fmtPct(pct, 1)}</td>
      <td class="r"><button class="ghost sm del" data-del="${esc(code)}" aria-label="刪除 ${esc(s.name)} 的持倉">刪除</button></td></tr>`;
  }).join("");
  const trades = SIM.trades.slice().reverse().map((t) => {
    const d = t.market === "US" ? 2 : t.price >= 1000 ? 0 : 2;
    return `<div class="trade"><div class="trade-top"><span><span class="act act-${t.action}">${t.action}</span> <b>${esc(t.name)}</b> <span class="xs muted">${esc(t.code)}</span>${t.manual ? `<span class="bt">補登</span>` : t.backtest ? `<span class="bt">回測</span>` : ""}</span>
      <span class="xs muted">${esc(t.date)}</span></div>
      <div class="sm num">${fmt(t.shares, 0)} 股 @ ${fmt(t.price, d)}${isNum(t.pnl) ? `　<span class="${dirCls(t.pnl)}">${money(t.pnl, t.market === "US" ? "US" : "TW")}</span>` : ""}${t.round ? `　<span class="xs ${dirCls(t.round.pct)}">這一輪 ${fmtPct(t.round.pct, 1)}</span>` : ""}</div>
      <div class="why">${t.exec_at === "intraday" ? `${esc(dayTxt(t.date))}盤中 ${esc((t.time || "").slice(11, 16))} 用當時價格成交。` : t.decided ? `${esc(dayTxt(t.decided))}收盤決定、${esc(dayTxt(t.date))}開盤成交。` : ""}${esc(t.reason || "")}</div></div>`;
  }).join("");
  el.innerHTML = `<h2><span class="ico">◎</span>模擬操盤</h2>
    <p class="sub xs muted">網站依「評分標準」的操盤手規則自動下單：台股盤中更新時用當時價格成交，收盤後更新的下個交易日開盤成交；扣掉手續費（國泰網路下單 2.8 折）與證交稅。${btDates.length ? `一開始用最近 8 個交易日回測（到 ${esc(btDates.sort().pop())}），之後每天收盤自動記帳。` : ""}</p>
    <div class="stat-grid">
      ${healthCards(st, statCard)}
    </div>
    <div class="sec-head" style="margin-top:16px"><h3 style="margin:0">目前持倉（${pos.length}）</h3><button class="pill-btn" id="btn-addpos">＋ 新增持股</button></div>
    ${manageBox()}
    ${pos.length ? `<table class="tbl"><thead><tr><th>股票</th><th class="r">數量</th><th class="r">均價</th><th class="r">報酬</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="muted sm">空手中。</p>`}
    ${pendingList()}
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
    if (s.data_date) $("#f-date").value = s.data_date;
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
      if (Rules.isWeekend(date)) { msg.className = "xs down"; msg.textContent = "週六日不交易，請選交易日"; return; }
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

function pauseNote() {
  const g = SIM && SIM.guard, today = tpeNow().toISOString().slice(0, 10);
  if (!g || !g.pause) return "";
  const on = [["TW", "台股"], ["US", "美股"]].filter(([m]) => g.pause[m] && g.pause[m] >= today);
  return on.length ? `<p class="xs warn" style="margin:6px 0 0">近期連續停損：${on.map(([m, n]) => `${n}暫停開新倉到 ${esc(dayTxt(g.pause[m]))}`).join("、")}，已經抱著的照常管理。</p>` : "";
}

function pendingList() {
  const P = (SIM && SIM.pending) || {};
  const rows = Object.entries(P);
  if (!rows.length) return "";
  const name = (c) => (DATA.stocks.find((x) => x.code === c) || { name: c }).name;
  return `<h3 style="margin:16px 0 0">掛單（下個交易日開盤成交，${rows.length}）</h3>
    ${rows.map(([c, p]) => `<div class="trade"><div class="trade-top"><span><span class="act act-${p.action}">${p.action}</span> <b>${esc(name(c))}</b> <span class="xs muted">${esc(c)}</span></span>
      <span class="xs muted">${esc(dayTxt(p.decided))}收盤決定</span></div>
      <div class="sm num">${fmt(p.exec.shares, 0)} 股，開盤價成交</div><div class="why">${esc(p.why || "")}</div></div>`).join("")}`;
}

/* ---------- 體檢數字（模擬操盤與回測共用） ---------- */
const pctTxt = (n, d = 1) => (isNum(n) ? `${n > 0 ? "+" : ""}${n.toFixed(d)}%` : "—");
function healthCards(st, card) {
  const h = st.health || {};
  const bm = h.by_market || {};
  const mk = (m, label) => {
    const x = bm[m];
    if (!x) return "";
    if (!x.peak_invested && !x.pnl) return "";
    return card(`${label}損益`, money(x.pnl, m),
      `報酬率 ${pctTxt(x.return_pct, 1)}（以最多同時投入 ${m === "US" ? `$${Math.round(x.peak_invested).toLocaleString("en-US")}` : `${(x.peak_invested / 10000).toFixed(0)} 萬`} 計）・最大回撤 ${money(-x.mdd.amount, m)}`, dirCls(x.pnl));
  };
  const n = h.rounds || 0;
  return `${mk("TW", "台股")}${mk("US", "美股")}
    ${card("勝率", isNum(h.win_rate) ? `${h.win_rate.toFixed(0)}%` : "—", `${n} 輪賺 ${h.wins || 0} 輪${h.open ? `（含 ${h.open} 檔還沒賣，按最後收盤算）` : ""}`)}
    ${card("賺賠比", isNum(h.payoff) ? h.payoff.toFixed(2) : "—", `平均賺 ${pctTxt(h.avg_win_pct)}／賠 ${isNum(h.avg_loss_pct) ? `−${h.avg_loss_pct.toFixed(1)}%` : "—"}`)}
    ${card("單筆期望值", pctTxt(h.expectancy_pct, 2), isNum(h.expectancy_pct) ? (h.expectancy_pct > 0 ? "大於 0：長期跑下去會賺" : "小於等於 0：長期跑下去不會賺") : "還沒有完成的交易", dirCls(h.expectancy_pct))}
    ${card("交易筆數", `${st.trades ?? 0}`, n < 20 ? "樣本不到 20 輪，數字僅供參考" : `持倉 ${st.open_positions ?? 0} 檔`)}`;
}

/* ---------- 回測 ---------- */
let HIST = null;
const BKEY = "bt_params_v1";
const BT_FIELDS = [
  ["進場", [
    ["month_max", "距月線上限 %", 0.5], ["vol_min", "量比門檻", 0.05], ["rsi_lo", "RSI 下限", 1], ["rsi_hi", "RSI 上限", 1],
    ["chg5_max", "近 5 日漲幅上限 %", 0.5], ["chip_min", "籌碼分門檻（台股）", 1],
    ["vol_red", "爆大量要收紅K才算", "check"],
    ["mkt_filter", "大盤跌破月線不開新倉", "check"], ["exec_next", "隔天開盤成交（取消＝當天收盤）", "check"],
    ["use_ma", "要求均線多頭", "check"], ["use_vol", "要求量比", "check"], ["use_rsi", "要求 RSI 區間", "check"],
    ["use_chg5", "要求 5 日漲幅", "check"], ["use_chips", "要求籌碼（台股）", "check"], ["trial", "只差一項就試單", "check"],
  ]],
  ["加碼／減碼", [
    ["add_atr", "加碼：比上次買價高 N×ATR", 0.25], ["max_buys", "最多買幾次", 1],
    ["take_atr", "減碼：漲到成本＋N×ATR", 0.25], ["take_rsi", "減碼：RSI 超過", 1],
  ]],
  ["成本（預設國泰網路下單）", [
    ["fees", "計入券商手續費", "check"], ["tax", "計入證交稅（賣出時）", "check"],
    ["fee_discount", "台股手續費折數（國泰 2.8，10＝不打折）", 0.1],
    ["fee_min", "台股手續費每筆最低（元）", 1], ["us_fee_pct", "美股手續費 %", 0.05],
  ]],
  ["出場（三段式防守線）", [
    ["max_loss_pct", "單筆最多賠 %（0＝不設）", 1],
    ["cool_stock_days", "虧損出場後幾個交易日不買回（0＝不設）", 1],
    ["cool_mkt_days", "連續停損後暫停開新倉幾天（0＝不設）", 1],
    ["cool_mkt_n", "… 幾筆虧損出場觸發", 1], ["cool_mkt_window", "… 在幾個交易日內", 1],
    ["hold_losers", "虧損時不停損（還沒到保本前不賣）", "check"],
    ["stop_atr", "① 進場價 − N×ATR", 0.25], ["be_atr", "② 獲利 ≥ N×ATR 拉到保本", 0.25],
    ["tight_atr", "③ 獲利 ≥ N×ATR 收緊", 0.25], ["tight_month", "③ 或距月線 > N%", 0.5],
    ["trail_atr", "③ 最高收盤 − N×ATR", 0.25], ["trail_ma5", "③ 和五日線取較高", "check"],
  ]],
];
const btDefaults = () => { const P = Rules.params(th()); return { ...P, exec_next: P.exec_at !== "close", market: "all", includeCore: true }; };
const ruleSig = () => JSON.stringify((DATA.thresholds && DATA.thresholds.params) || {});

async function renderBacktest() {
  const el = $("#bt");
  if (!HIST) {
    el.innerHTML = `<h2><span class="ico">◎</span>回測</h2><p class="muted sm">載入近三年資料中…</p>`;
    try {
      const r = await fetch("data/history.json?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      HIST = await r.json();
    } catch {
      el.innerHTML = `<h2><span class="ico">◎</span>回測</h2><div class="empty">還沒有回測資料。下一次 GitHub 跑完（第一次要補三年行情，約 40 分鐘）就會出現。</div>`;
      return;
    }
  }
  const dcol = HIST.cols.indexOf("date");
  const all = new Set();
  for (const m of Object.values(HIST.stocks)) for (const r of m.rows) all.add(r[dcol]);
  const dates = [...all].sort();
  const first = dates[0], last = dates[dates.length - 1];
  let saved = store.get(BKEY, null);
  if (saved && saved.sig !== ruleSig()) saved = { from: saved.from, to: saved.to, market: saved.market, includeCore: saved.includeCore };
  const P = { ...btDefaults(), ...(saved || {}) };
  const from = P.from && P.from >= first ? P.from : first, to = P.to && P.to <= last ? P.to : last;
  const field = ([k, label, step]) => step === "check"
    ? `<label class="chk"><input type="checkbox" data-k="${k}" ${P[k] ? "checked" : ""}> ${label}</label>`
    : `<label>${label}<input type="number" data-k="${k}" step="${step}" value="${P[k]}"></label>`;
  el.innerHTML = `<h2><span class="ico">◎</span>回測</h2>
    <p class="sub xs muted">用和操盤手一樣的規則，把近三年每天重播一次。改下面的標準再按「開始回測」，不會影響網站上的操盤手。以收盤價成交；手續費與證交稅可以在「成本」裡設定。</p>
    <div class="box">
      <div class="form-grid">
        <label>開始<input type="date" id="bt-from" min="${first}" max="${last}" value="${from}"></label>
        <label>結束<input type="date" id="bt-to" min="${first}" max="${last}" value="${to}"></label>
      </div>
      <div class="chips-row">${[["1 個月", 1], ["3 個月", 3], ["6 個月", 6], ["1 年", 12], ["3 年", 36]].map(([t, m]) => `<button class="ghost sm" data-months="${m}">近 ${t}</button>`).join("")}</div>
      <div class="form-grid">
        <label>市場<select id="bt-market"><option value="all">台股＋美股</option><option value="TW">只測台股</option><option value="US">只測美股</option></select></label>
        <label class="chk" style="align-self:end"><input type="checkbox" id="bt-core" ${P.includeCore ? "checked" : ""}> 包含存股 ETF</label>
      </div>
    </div>
    ${BT_FIELDS.map(([title, fs]) => `<details class="box bt-group" ${title === "進場" ? "open" : ""}><summary><b>${title}</b></summary><div class="form-grid">${fs.map(field).join("")}</div></details>`).join("")}
    <div class="row-end"><button class="ghost" id="bt-reset">恢復預設</button><button class="pill-btn" id="bt-run">開始回測</button></div>
    <p class="xs muted">台股籌碼只回溯到 ${esc(HIST.chip_from || "—")}，更早的日子籌碼條件自動略過。</p>
    <div id="bt-out"></div>`;
  $("#bt-market").value = P.market;
  el.querySelectorAll("[data-months]").forEach((b) => (b.onclick = () => {
    const d = new Date(last); d.setMonth(d.getMonth() - +b.dataset.months);
    const iso = d.toISOString().slice(0, 10);
    $("#bt-from").value = iso < first ? first : iso; $("#bt-to").value = last;
  }));
  $("#bt-reset").onclick = () => { store.set(BKEY, null); renderBacktest(); };
  $("#bt-run").onclick = () => runBacktest(first, last);
}

function readBtParams() {
  const P = { market: $("#bt-market").value, includeCore: $("#bt-core").checked,
    from: $("#bt-from").value, to: $("#bt-to").value };
  document.querySelectorAll("#bt [data-k]").forEach((i) => (P[i.dataset.k] = i.type === "checkbox" ? i.checked : +i.value));
  return P;
}

function runBacktest(first, last) {
  const P = readBtParams();
  const out = $("#bt-out");
  if (!P.from || !P.to || P.from > P.to) { out.innerHTML = `<p class="down sm">開始日要早於結束日</p>`; return; }
  store.set(BKEY, { ...P, sig: ruleSig() });
  const params = {};
  for (const [, fs] of BT_FIELDS) for (const [k] of fs) params[k] = P[k];
  params.exec_at = P.exec_next ? "next_open" : "close";
  delete params.exec_next;
  const t0 = performance.now();
  const res = Backtest.backtest({ history: HIST, from: P.from, to: P.to, params, th: th(),
    market: P.market, includeCore: P.includeCore });
  const ms = performance.now() - t0;
  const statCard = (k, v, sub, cls = "") => `<div class="stat"><div class="k">${k}</div><div class="v ${cls}">${v}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>`;
  const st = { health: res.metrics, trades: res.trades.length, open_positions: Object.keys(res.positions).length };
  if (P.market === "TW") delete st.health.by_market.US;
  if (P.market === "US") delete st.health.by_market.TW;
  const open = Object.entries(res.positions);
  const rows = res.trades.slice().reverse().map((t) => {
    const d = t.market === "US" ? 2 : t.price >= 1000 ? 0 : 2;
    const qty = t.market === "US" ? `${t.shares} 股` : `${t.shares / 1000} 張`;
    return `<tr><td class="xs">${esc(t.date.slice(5))}</td><td><b>${esc(t.name)}</b></td><td><span class="act act-${t.action}">${t.action}</span></td>
      <td class="r num">${qty}<div class="xs muted">@ ${fmt(t.price, d)}</div></td>
      <td class="r ${dirCls(t.pnl)}">${isNum(t.pnl) ? money(t.pnl, t.market === "US" ? "US" : "TW") : ""}${t.round ? `<div class="xs">${pctTxt(t.round.pct)}</div>` : ""}</td></tr>`;
  }).join("");
  out.innerHTML = `<h3 style="margin:18px 0 6px">結果 <span class="xs muted">${esc(P.from)} ～ ${esc(P.to)}・${res.dates.length} 個交易日・${ms.toFixed(0)} 毫秒</span></h3>
    <div class="stat-grid">${healthCards(st, statCard)}</div>
    ${res.chip.total && res.chip.skipped ? `<p class="xs muted">台股有 ${Math.round((res.chip.skipped / res.chip.total) * 100)}% 的日子超出籌碼回溯範圍，那些日子沒看籌碼條件。</p>` : ""}
    <div class="eq-box"><div class="xs muted">累計損益（含未實現；${P.market === "all" ? "右軸台股元、左軸美股美元" : P.market === "US" ? "美元" : "台幣"}）</div><div id="bt-chart" class="eq-chart"></div></div>
    ${splitBox(res, P)}
    ${holdTable(res)}
    ${res.unfilled.length ? `<p class="xs muted" style="margin:8px 0 0">最後一天收盤後的訊號（下個交易日才成交，不算進結果）：${res.unfilled.map((u) => `${esc(u.name)} ${u.action}`).join("、")}</p>` : ""}
    <h3 style="margin:16px 0 0">交易明細（${res.trades.length}）</h3>
    ${rows ? `<table class="tbl bt-tbl"><thead><tr><th>日期</th><th>股票</th><th>動作</th><th class="r">數量</th><th class="r">損益</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="muted sm">這段期間沒有任何交易，可以試著放寬進場標準。</p>`}`;
  drawEquity(res, P);
  out.scrollIntoView({ behavior: "smooth", block: "start" });
}

function splitBox(res, P) {
  const cell = (m, label) => {
    if ((P.market === "TW" && m === "US") || (P.market === "US" && m === "TW")) return "";
    const x = res.split[m], tot = x.realized + x.unrealized;
    if (!tot && !res.trades.some((t) => (t.market === "US") === (m === "US"))) return "";
    return `<tr><td><b>${label}</b></td><td class="r ${dirCls(x.realized)}">${money(x.realized, m)}</td>
      <td class="r ${dirCls(x.unrealized)}">${money(x.unrealized, m)}</td><td class="r ${dirCls(tot)}"><b>${money(tot, m)}</b></td></tr>`;
  };
  const rows = cell("TW", "台股") + cell("US", "美股");
  return rows ? `<table class="tbl" style="margin-top:12px"><thead><tr><th></th><th class="r">已實現</th><th class="r">未實現</th><th class="r">合計</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="xs muted" style="margin:4px 0 0">已實現＝賣掉、減碼的損益（扣手續費和稅）；未實現＝結束那天還抱著的，按最後收盤價算，沒有扣賣出的稅。</p>` : "";
}

function holdTable(res) {
  const open = Object.entries(res.positions);
  if (!open.length) return `<p class="sm muted" style="margin:10px 0 0">結束時沒有持股。</p>`;
  const rows = open.map(([c, p]) => {
    const d = p.market === "US" ? 2 : p.avg_cost >= 1000 ? 0 : 2;
    const qty = p.market === "US" ? `${p.shares} 股` : `${fmt(p.shares / 1000, p.shares % 1000 ? 1 : 0)} 張`;
    const u = (p.last_close - p.avg_cost) * p.shares;
    return `<tr><td><b>${esc(p.name)}</b><div class="xs muted">${esc(p.entry_date)} 進場${p.style === "存股" ? "・存股" : ""}</div></td>
      <td class="r">${qty}</td><td class="r">${fmt(p.avg_cost, d)}<div class="xs muted">收 ${fmt(p.last_close, d)}</div></td>
      <td class="r ${dirCls(u)}">${money(u, p.market === "US" ? "US" : "TW")}<div class="xs">${pctTxt((p.last_close / p.avg_cost - 1) * 100)}</div></td></tr>`;
  }).join("");
  return `<h3 style="margin:14px 0 0">結束時還抱著（${open.length}）</h3>
    <table class="tbl"><thead><tr><th>股票</th><th class="r">數量</th><th class="r">均價</th><th class="r">未實現</th></tr></thead><tbody>${rows}</tbody></table>`;
}

let eqChart = null;
function drawEquity(res, P) {
  const box = $("#bt-chart");
  if (!box || !window.LightweightCharts) return;
  if (eqChart) { eqChart.remove(); eqChart = null; }
  const css = getComputedStyle(document.documentElement);
  const v = (k) => css.getPropertyValue(k).trim();
  eqChart = LightweightCharts.createChart(box, {
    autoSize: true,
    layout: { background: { color: v("--card2") }, textColor: v("--muted"), fontSize: 11 },
    grid: { vertLines: { color: v("--line") }, horzLines: { color: v("--line") } },
    rightPriceScale: { borderColor: v("--line") }, timeScale: { borderColor: v("--line") },
    localization: { locale: "zh-TW" },
    leftPriceScale: { visible: P.market === "all", borderColor: v("--line") },
    handleScroll: { vertTouchDrag: false },
  });
  const lines = [["TW", "#5b8cff", "台股"], ["US", "#3fd0c9", "美股"]];
  for (const [m, color, title] of lines) {
    if ((P.market === "TW" && m === "US") || (P.market === "US" && m === "TW")) continue;
    const ser = eqChart.addLineSeries({ color, lineWidth: 2, title, priceLineVisible: false,
      priceScaleId: m === "US" && P.market === "all" ? "left" : "right",
      priceFormat: { type: "custom", formatter: (x) => (m === "US" ? `$${Math.round(x).toLocaleString("en-US")}` : `${(x / 10000).toFixed(1)}萬`) } });
    ser.setData(res.equity[m].map((p) => ({ time: p.date, value: p.value })));
  }
  eqChart.timeScale().fitContent();
}

document.querySelectorAll("#tabs button").forEach((b) => (b.onclick = () => {
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x === b));
  const tab = b.dataset.tab;
  for (const t of ["watch", "sim", "bt"]) $(`#view-${t}`).hidden = t !== tab;
  if (tab === "sim") renderSim();
  if (tab === "bt") renderBacktest();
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
