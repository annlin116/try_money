"use strict";
/* 看盤前端：讀 data/watch.json，持股只存在 localStorage。 */

const GROUPS = ["台股ETF", "台股個股", "美股ETF", "美股個股"];
const NA = '<span class="muted">資料不足</span>';
const HKEY = "holdings_v1";
let DATA = null;
let chart = null;

/* ---------- 小工具 ---------- */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isNum = (n) => typeof n === "number" && isFinite(n);
function fmt(n, d = 2) {
  if (!isNum(n)) return NA;
  return n.toLocaleString("zh-TW", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtPct(n, d = 1) {
  if (!isNum(n)) return NA;
  return `${n > 0 ? "+" : ""}${n.toFixed(d)}%`;
}
const dirCls = (n) => (!isNum(n) || n === 0 ? "" : n > 0 ? "up" : "down");
function priceDigits(s) {
  const c = s.ind && s.ind.close;
  if (s.market === "US") return 2;
  return isNum(c) && c >= 1000 ? 0 : 2;
}
function dataLabel(s) {
  if (!s.data_date) return "無資料";
  if (s.data_kind === "盤中") {
    const t = s.data_time ? s.data_time.slice(11, 16) : "";
    return `${s.data_date} ${t} 盤中${s.market === "US" ? "（美東）" : ""}`;
  }
  return `${s.data_date} 收盤`;
}

/* ---------- 持股（本機） ---------- */
function loadH() {
  try { return JSON.parse(localStorage.getItem(HKEY) || "{}"); } catch { return {}; }
}
function saveH(h) {
  try { localStorage.setItem(HKEY, JSON.stringify(h)); } catch { alert("這個瀏覽器不允許儲存（可能是無痕模式）"); }
}

/* ---------- 主題 ---------- */
function applyTheme(t) {
  const theme = t || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#111214" : "#f6f6f4";
  if (chart) drawChart(currentCode());
}
$("#btn-theme").onclick = () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.setItem("theme", next); } catch {}
  applyTheme(next);
};
applyTheme((() => { try { return localStorage.getItem("theme"); } catch { return null; } })());

/* ---------- 列表 ---------- */
function chips(s) {
  const i = s.ind;
  if (!i) return `<div class="chips"><span class="chip">資料不足</span></div>`;
  const out = [];
  const ml = i.month_line;
  if (ml) {
    const tag = ml.just_reclaimed ? "剛站回月線" : ml.just_broke ? "剛跌破月線" : ml.above ? "站上月線" : "月線下";
    out.push(`<span class="chip ${ml.above ? "up" : "down"}">${tag} ${fmtPct(ml.dist_pct)}</span>`);
  } else out.push(`<span class="chip">月線 資料不足</span>`);
  if (i.ma && i.ma.state) {
    const t = i.ma.just_turned_bull ? "剛轉多頭排列" : i.ma.state;
    out.push(`<span class="chip ${i.ma.state === "多頭排列" ? "up" : i.ma.state === "空頭排列" ? "down" : ""}">${t}</span>`);
  }
  if (isNum(i.volume_ratio)) {
    const partial = s.volume_partial ? "（盤中累計）" : "";
    const c = i.volume_flag === "爆大量" ? "warn" : "";
    out.push(`<span class="chip ${c}">量比 ${i.volume_ratio.toFixed(2)}${i.volume_flag === "爆大量" && !partial ? " 爆大量" : ""}${partial}</span>`);
  }
  if (isNum(i.rsi14)) {
    const c = i.rsi14 > 75 ? "warn" : "";
    out.push(`<span class="chip ${c}">RSI ${i.rsi14.toFixed(0)} ${i.rsi_label}</span>`);
  }
  if (isNum(i.atr_pct)) out.push(`<span class="chip">ATR ${i.atr_pct.toFixed(1)}%</span>`);
  return `<div class="chips">${out.join("")}</div>`;
}

function renderList() {
  const el = $("#list");
  if (!DATA) return;
  const by = {};
  for (const s of DATA.stocks) (by[s.type] ||= []).push(s);
  let html = "";
  for (const g of GROUPS) {
    if (!by[g]) continue;
    html += `<div class="group-title">${g}</div>`;
    for (const s of by[g]) {
      const i = s.ind;
      const d = priceDigits(s);
      html += `<button class="card" data-code="${esc(s.code)}">
        <div class="c-top">
          <div class="c-name"><span class="code">${esc(s.code)}</span>${esc(s.name)}</div>
          <div class="c-price">${i ? fmt(i.close, d) : NA}<span class="chg ${dirCls(i && i.change_pct)}">${i ? fmtPct(i.change_pct, 2) : ""}</span></div>
        </div>
        ${chips(s)}
        <div class="c-meta">資料：${esc(dataLabel(s))}${s.source ? "・" + esc(s.source) : ""}</div>
        ${s.error ? `<div class="err">⚠ ${esc(s.error)}</div>` : ""}
      </button>`;
    }
  }
  el.innerHTML = html;
  el.querySelectorAll(".card").forEach((b) => (b.onclick = () => { cameFromList = true; location.hash = "s/" + b.dataset.code; }));
}

function renderHeader() {
  const g = DATA.generated_at;
  $("#gen").textContent = `頁面資料產生於 ${g.slice(0, 10)} ${g.slice(11, 16)}（台北時間）・各股行情時點見卡片`;
  const bad = DATA.status.filter((x) => !x.ok);
  $("#status").innerHTML = bad.length
    ? `<div class="banner">⚠ 部分資料沒抓到：${bad.map((x) => `${esc(x.source)}（${esc(x.detail)}）`).join("；")}。沒抓到的股票顯示上次成功的資料或「資料不足」，下次排程會再試。</div>`
    : "";
}

/* ---------- 個股頁 ---------- */
const currentCode = () => (location.hash.startsWith("#s/") ? decodeURIComponent(location.hash.slice(3)) : null);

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
  const box = $("#chart");
  if (chart) { chart.remove(); chart = null; }
  if (!s || !s.bars.length) { box.innerHTML = `<div class="empty">資料不足，無法畫 K 線</div>`; return; }
  box.innerHTML = "";
  const css = getComputedStyle(document.documentElement);
  const v = (k) => css.getPropertyValue(k).trim();
  chart = LightweightCharts.createChart(box, {
    autoSize: true,
    layout: { background: { color: v("--card") }, textColor: v("--muted"), fontSize: 11 },
    grid: { vertLines: { color: v("--line") }, horzLines: { color: v("--line") } },
    rightPriceScale: { borderColor: v("--line") },
    timeScale: { borderColor: v("--line"), rightOffset: 3 },
    localization: { locale: "zh-TW" },
  });
  const up = v("--up"), down = v("--down");
  const prec = priceDigits(s);
  const candles = chart.addCandlestickSeries({
    upColor: up, downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down,
    priceFormat: { type: "price", precision: prec, minMove: prec === 0 ? 1 : 0.01 },
  });
  candles.setData(s.bars.map((b) => ({ time: b.date, open: b.open, high: b.high, low: b.low, close: b.close })));
  const vol = chart.addHistogramSeries({ priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  candles.priceScale().applyOptions({ scaleMargins: { top: 0.06, bottom: 0.24 } });
  vol.setData(s.bars.map((b, i) => ({
    time: b.date, value: b.volume,
    color: (i && b.close < s.bars[i - 1].close ? down : up) + "66",
  })));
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

function atrBox(s, h) {
  const i = s.ind;
  if (!i || !isNum(i.atr14) || !isNum(i.close)) return `<div class="box"><h3>ATR 與停損停利</h3>${NA}</div>`;
  const d = priceDigits(s);
  const atr2 = i.atr14 * 2;
  const hasCost = isNum(h.cost) && h.cost > 0;
  const buy = hasCost ? h.cost : i.close;
  const stop = buy - atr2, take = buy + atr2;
  const trail = isNum(i.high_close_20) ? i.high_close_20 - atr2 : null;
  const alerts = [];
  if (hasCost && i.close < stop) alerts.push(`<div class="alert bad">已跌破停損價 ${fmt(stop, d)}</div>`);
  if (isNum(trail) && i.close < trail) alerts.push(`<div class="alert bad">已跌破移動停利線（試算）${fmt(trail, d)}</div>`);
  if (hasCost && i.close >= take) alerts.push(`<div class="alert good">已到停利參考 ${fmt(take, d)}：可考慮分批停利，或把停損上移到成本</div>`);
  let volNote = "";
  if (isNum(i.atr_pct_rank60)) {
    const r = i.atr_pct_rank60;
    if (r >= 80) volNote = `波動處於近 60 日偏高區（百分位 ${r.toFixed(0)}）：正常震盪大、停損距離放寬，部位宜縮小。`;
    else if (r <= 25 && isNum(i.volume_ratio) && i.volume_ratio >= DATA.thresholds.volume_confirm && !s.volume_partial)
      volNote = `波動處於近 60 日低檔（百分位 ${r.toFixed(0)}）且量能放大：可能是突破前兆。`;
    else volNote = `ATR% 位於近 60 日百分位 ${r.toFixed(0)}。`;
  }
  return `<div class="box"><h3>ATR 與停損停利</h3>
    <dl class="kv">
      <dt>ATR(14)</dt><dd>${fmt(i.atr14, d === 0 ? 1 : 2)}</dd>
      <dt>ATR%</dt><dd>${fmt(i.atr_pct, 2)}%</dd>
      <dt>2×ATR 距離</dt><dd>${fmt(atr2, d === 0 ? 1 : 2)}（${fmt((atr2 / i.close) * 100, 1)}%）</dd>
      <dt>${hasCost ? "停損價（以成本計）" : "參考停損（以最新價試算）"}</dt><dd class="down">${fmt(stop, d)}</dd>
      <dt>${hasCost ? "停利參考（以成本計）" : "參考停利（以最新價試算）"}</dt><dd class="up">${fmt(take, d)}</dd>
      <dt>移動停利線（試算）</dt><dd>${isNum(trail) ? fmt(trail, d) : NA}</dd>
    </dl>
    <p class="small muted">停損＝買進價−2×ATR；停利參考＝買進價＋2×ATR。沒有進場紀錄，移動停利線以近 20 日最高收盤價−2×ATR 試算。ATR 只代表波動幅度，不代表方向。${volNote}</p>
    ${alerts.join("")}</div>`;
}

function holdingBox(s, h) {
  const i = s.ind;
  let pl = "";
  if (isNum(h.shares) && h.shares > 0 && isNum(h.cost) && h.cost > 0 && i && isNum(i.close)) {
    const mv = h.shares * i.close, pnl = (i.close - h.cost) * h.shares;
    const unit = s.market === "US" ? "USD" : "TWD";
    pl = `<dl class="kv" style="margin-top:10px">
      <dt>市值</dt><dd>${fmt(mv, 0)} ${unit}</dd>
      <dt>未實現損益</dt><dd class="${dirCls(pnl)}">${fmt(pnl, 0)} ${unit}（${fmtPct((i.close / h.cost - 1) * 100, 2)}）</dd></dl>`;
  }
  return `<div class="box"><h3>我的持股（只存在這台裝置）</h3>
    <div class="form-grid">
      <label>股數<input id="h-shares" type="number" inputmode="decimal" min="0" value="${esc(h.shares ?? "")}" placeholder="未填＝純追蹤"></label>
      <label>平均成本<input id="h-cost" type="number" inputmode="decimal" min="0" step="any" value="${esc(h.cost ?? "")}"></label>
      <label class="full">關鍵字（股癌話題比對用，逗號分隔）<input id="h-kw" value="${esc(h.keywords ?? "")}" placeholder="例：記憶體, DRAM"></label>
      <label class="full">備註<input id="h-note" value="${esc(h.note ?? "")}"></label>
    </div>
    <div class="row-end"><button id="h-clear" class="ghost">清除</button><button id="h-save">儲存</button></div>
    ${pl}</div>`;
}

function renderDetail(code) {
  const s = DATA.stocks.find((x) => x.code === code);
  if (!s) { location.hash = ""; return; }
  const i = s.ind, d = priceDigits(s);
  const H = loadH(), h = H[code] || {};
  $("#d-title").textContent = `${s.code} ${s.name}`;
  $("#d-quote").innerHTML = i
    ? `<span class="big">${fmt(i.close, d)}</span> <span class="${dirCls(i.change_pct)}">${fmtPct(i.change_pct, 2)}</span>
       <div class="small muted">資料：${esc(dataLabel(s))}・${esc(s.source || "")}</div>
       ${s.error ? `<div class="err">⚠ ${esc(s.error)}</div>` : ""}`
    : `<div class="empty">資料不足${s.error ? "：" + esc(s.error) : ""}</div>`;
  const ml = i && i.month_line, ma = i && i.ma, sr = i && i.sr;
  const unit = s.volume_unit || "";
  const lastVol = s.bars.length ? s.bars[s.bars.length - 1].volume : null;
  $("#d-body").innerHTML = `
    <div class="box"><h3>技術面</h3><dl class="kv">
      <dt>月線（20 日均線）</dt><dd>${ml ? fmt(ml.ma20, d) : NA}</dd>
      <dt>距月線</dt><dd class="${ml ? dirCls(ml.dist_pct) : ""}">${ml ? fmtPct(ml.dist_pct, 2) + (ml.just_reclaimed ? "・剛站回" : ml.just_broke ? "・剛跌破" : "") : NA}</dd>
      <dt>MA5 / MA10 / MA20</dt><dd>${ma ? `${fmt(ma.ma5, d)} / ${fmt(ma.ma10, d)} / ${fmt(ma.ma20, d)}` : NA}</dd>
      <dt>均線排列</dt><dd>${ma && ma.state ? ma.state + (ma.just_turned_bull ? "（剛轉強）" : "") : NA}</dd>
      <dt>成交量</dt><dd>${isNum(lastVol) ? fmt(lastVol, 0) + " " + unit + (s.volume_partial ? "（盤中累計）" : "") : NA}</dd>
      <dt>量比（÷前 20 日均量）</dt><dd>${i && isNum(i.volume_ratio) ? i.volume_ratio.toFixed(2) + "・" + i.volume_flag : NA}</dd>
      <dt>RSI(14)</dt><dd>${i && isNum(i.rsi14) ? i.rsi14.toFixed(1) + "・" + i.rsi_label : NA}</dd>
      <dt>近 5 日 / 20 日</dt><dd>${i ? `<span class="${dirCls(i.chg5_pct)}">${fmtPct(i.chg5_pct)}</span> / <span class="${dirCls(i.chg20_pct)}">${fmtPct(i.chg20_pct)}</span>` : NA}</dd>
      <dt>支撐 / 壓力</dt><dd>${sr ? `${fmt(sr.support, d)} / ${fmt(sr.resistance, d)}${sr.days < 60 ? `（僅 ${sr.days} 日）` : ""}` : NA}</dd>
    </dl>${s.volume_partial ? `<p class="small muted">盤中量是累計到目前的量，量比會偏低，收盤後才準。</p>` : ""}</div>
    ${atrBox(s, h)}
    ${holdingBox(s, h)}
    <p class="small muted" style="margin-top:14px">追蹤參考，非投資建議。</p>`;

  const num = (id) => { const x = parseFloat($(id).value); return isFinite(x) ? x : null; };
  $("#h-save").onclick = () => {
    const all = loadH();
    all[code] = { shares: num("#h-shares"), cost: num("#h-cost"), keywords: $("#h-kw").value.trim(), note: $("#h-note").value.trim() };
    saveH(all); renderDetail(code);
  };
  $("#h-clear").onclick = () => { const all = loadH(); delete all[code]; saveH(all); renderDetail(code); };
  drawChart(code);
}

/* ---------- 路由 ---------- */
function route() {
  const code = currentCode();
  const sheet = $("#detail");
  if (code && DATA) {
    sheet.hidden = false;
    document.body.style.overflow = "hidden";
    renderDetail(code);
    sheet.scrollTop = 0;
  } else {
    sheet.hidden = true;
    document.body.style.overflow = "";
    if (chart) { chart.remove(); chart = null; }
  }
}
window.addEventListener("hashchange", route);
// 從列表點進來才用 history.back()；直接開個股連結時，返回只回列表、不離開網站
let cameFromList = false;
$("#btn-back").onclick = () => {
  if (cameFromList) { cameFromList = false; history.back(); }
  else location.hash = "";
};

/* ---------- 持股備份 ---------- */
$("#btn-holdings").onclick = () => {
  $("#holdings-json").value = JSON.stringify(loadH(), null, 1);
  $("#dlg-holdings").showModal();
};
$("#btn-import").onclick = () => {
  try {
    const obj = JSON.parse($("#holdings-json").value || "{}");
    if (typeof obj !== "object" || Array.isArray(obj)) throw new Error();
    saveH(obj); alert("已匯入"); $("#dlg-holdings").close();
    if (currentCode()) renderDetail(currentCode());
  } catch { alert("格式不對，請貼上完整的備份文字"); }
};

/* ---------- 載入 ---------- */
async function load() {
  try {
    const r = await fetch("data/watch.json?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    DATA = await r.json();
  } catch {
    $("#list").innerHTML = `<div class="empty">還沒有資料。<br>第一次排程跑完（或在 GitHub 手動執行一次）後就會出現。</div>`;
    return;
  }
  renderHeader();
  renderList();
  route();
}
load();
