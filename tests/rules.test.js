// 操盤手規則與模擬測試：node --test tests/rules.test.js
const test = require("node:test");
const assert = require("node:assert");
const R = require("../docs/rules.js");
const { run } = require("../pipeline/sim.js");

const TH = { volume_confirm: 1.2, volume_burst: 1.5 };

function stock(over = {}) {
  const base = {
    code: "2330", name: "台積電", market: "TWSE", type: "台股個股", volume_partial: false, data_date: "2026-12-10",
    ind: {
      close: 105, change_pct: 1, month_line: { ma20: 100, above: true, dist_pct: 5, just_reclaimed: false, just_broke: false },
      ma: { ma5: 104, ma10: 102, ma20: 100, state: "多頭排列", just_turned_bull: false },
      volume_ratio: 1.3, rsi14: 60, chg5_pct: 4, atr14: 2, atr_pct: 1.9, high_close_20: 106,
      sr: { support: 95, resistance: 110, days: 10 },
    },
    chips: { applicable: true, total: 18, raw_total: 18, capped: false, trap: { triggered: false }, components: [{ name: "法人", score: 15 }, { name: "千張大戶", score: 3 }] },
  };
  return { ...base, ...over, ind: { ...base.ind, ...(over.ind || {}) }, chips: over.chips === undefined ? base.chips : over.chips };
}
const POS = { shares: 950, avg_cost: 105, buys: 1, last_buy_price: 105, reduced: false, entry_date: "2026-12-09", invested: 99750, realized: 0 };

// ---- 沒有持倉 ----
test("全部符合 → 買進 1 單位（台股 10 萬元）", () => {
  const a = R.trade(stock(), null, TH);
  assert.equal(a.action, "買進");
  assert.deepEqual(a.exec, { type: "buy", shares: Math.floor(100000 / 105) });
  assert.match(a.reason, /五日線 104\.00/);
});

test("美股 1 單位是 3,000 美元", () => {
  const a = R.trade(stock({ market: "US", type: "美股個股", chips: { applicable: false } }), null, TH);
  assert.equal(a.exec.shares, Math.floor(3000 / 105));
});

test("不符合 → 觀望，不下單", () => {
  const a = R.trade(stock({ ind: { rsi14: 72 } }), null, TH);
  assert.equal(a.action, "觀望");
  assert.equal(a.exec, null);
});

test("跌破月線但籌碼高 → 觀望並提醒", () => {
  const a = R.trade(stock({ ind: { month_line: { ma20: 110, above: false, dist_pct: -4.5 } }, chips: { applicable: true, total: 25, trap: { triggered: false }, components: [] } }), null, TH);
  assert.equal(a.action, "觀望");
  assert.ok(a.warnings.some((w) => w.includes("不能只靠籌碼")));
});

test("盤中量比不算數 → 觀望", () => {
  assert.equal(R.trade(stock({ volume_partial: true }), null, TH).action, "觀望");
});

// ---- 持倉中 ----
test("收盤跌破五日線 → 賣出全部", () => {
  const a = R.trade(stock({ ind: { close: 103.5 } }), POS, TH);
  assert.equal(a.action, "賣出");
  assert.deepEqual(a.exec, { type: "sell", shares: 950 });
});

test("買進當天跌破五日線不賣", () => {
  const a = R.trade(stock({ ind: { close: 103.5 } }), { ...POS, entry_date: "2026-12-10" }, TH);
  assert.equal(a.action, "續抱");
});

test("漲到成本＋2×ATR → 減碼一半，之後不重複減碼", () => {
  const s = stock({ ind: { close: 109.5, ma: { ma5: 107, ma10: 105, ma20: 100, state: "多頭排列" } } });
  const a = R.trade(s, POS, TH);
  assert.equal(a.action, "減碼");
  assert.equal(a.exec.shares, 475);
  // 已減碼過、也不符合加碼條件（RSI 偏熱）→ 續抱，不會天天減碼
  const s2 = stock({ ind: { close: 109.5, rsi14: 72, ma: { ma5: 107, ma10: 105, ma20: 100, state: "多頭排列" } } });
  assert.equal(R.trade(s2, { ...POS, reduced: true }, TH).action, "續抱");
});

test("RSI>75 → 減碼", () => {
  assert.equal(R.trade(stock({ ind: { rsi14: 78 } }), POS, TH).action, "減碼");
});

test("再次符合買進標準且比上次買價高 1×ATR → 加碼；不到 1×ATR → 續抱", () => {
  const p = { ...POS, avg_cost: 103, last_buy_price: 103 };
  assert.equal(R.trade(stock({ ind: { close: 105 } }), p, TH).action, "加碼");       // 105 ≥ 103+2
  assert.equal(R.trade(stock({ ind: { close: 104.5 } }), p, TH).action, "續抱");     // 104.5 < 105
});

test("最多買 3 次", () => {
  const p = { ...POS, avg_cost: 100, last_buy_price: 100, buys: 3, reduced: true };
  assert.equal(R.trade(stock({ ind: { close: 104.5 } }), p, TH).action, "續抱");
});

test("賣出優先於加碼、減碼", () => {
  const a = R.trade(stock({ ind: { close: 103, rsi14: 78 } }), POS, TH);
  assert.equal(a.action, "賣出");
});

// ---- 記帳 ----
test("applyExec：買進→加碼→減碼→賣出，損益與一輪報酬正確", () => {
  const s = (date, close) => stock({ data_date: date, ind: { close } });
  let r = R.applyExec(null, { action: "買進", why: "", exec: { type: "buy", shares: 100 } }, s("d1", 100));
  r = R.applyExec(r.pos, { action: "加碼", why: "", exec: { type: "add", shares: 100 } }, s("d2", 110));
  assert.equal(r.pos.avg_cost, 105);
  r = R.applyExec(r.pos, { action: "減碼", why: "", exec: { type: "reduce", shares: 100 } }, s("d3", 115));
  assert.equal(r.record.pnl, 1000);                 // (115-105)*100
  assert.equal(r.pos.shares, 100);
  r = R.applyExec(r.pos, { action: "賣出", why: "", exec: { type: "sell", shares: 100 } }, s("d4", 100));
  assert.equal(r.pos, null);
  assert.equal(r.record.pnl, -500);                 // (100-105)*100
  assert.equal(r.record.round.pnl, 500);            // 1000-500
  assert.ok(Math.abs(r.record.round.pct - 500 / 21000 * 100) < 1e-9);
});

// ---- 模擬重播 ----
function snap(date, close, ma5, extra = {}) {
  const s = stock({ data_date: date, ind: { close, ma: { ma5, ma10: 102, ma20: 100, state: "多頭排列" }, ...extra } });
  return { date, ind: s.ind, chips: s.chips };
}

test("sim：首次執行回測，跌破五日線賣出，回到觀望；重跑不重複記帳", () => {
  const watch = { thresholds: TH, generated_at: "2026-12-12T22:00+08:00",
    stocks: [{ code: "2330", name: "台積電", market: "TWSE", type: "台股個股", ind: { close: 101 } }] };
  const snapshots = { "2330": [
    snap("2026-12-08", 103, 104, { rsi14: 45 }),   // 不符合 → 觀望
    snap("2026-12-09", 105, 104),                  // 買進
    snap("2026-12-10", 105.5, 104.5),              // 續抱
    snap("2026-12-11", 104, 104.6),                // 跌破五日線 → 賣出
    snap("2026-12-12", 101, 103, { rsi14: 45 }),   // 空手 → 觀望
  ] };
  const st = run({ watch, snapshots, state: null, now: watch.generated_at });
  assert.deepEqual(st.trades.map((t) => t.action), ["買進", "賣出"]);
  assert.ok(st.trades.every((t) => t.backtest));
  assert.equal(st.last["2330"].action, "觀望");
  assert.equal(st.positions["2330"], undefined);
  assert.equal(st.stats.rounds, 1);
  assert.equal(st.stats.wins, 0);
  const again = run({ watch, snapshots, state: JSON.parse(JSON.stringify(st)), now: "later" });
  assert.equal(again.trades.length, 2);
  // 新的一天進來才處理，而且不是回測
  snapshots["2330"].push(snap("2026-12-15", 106, 104));
  const next = run({ watch, snapshots, state: again, now: "2026-12-15T22:00+08:00" });
  assert.equal(next.trades.length, 3);
  assert.equal(next.trades[2].action, "買進");
  assert.equal(next.trades[2].backtest, false);
});

test("overview 計數", () => {
  const items = [{ s: stock(), a: R.trade(stock(), null, TH) },
    { s: stock({ code: "2303", name: "聯電", ind: { month_line: { ma20: 110, above: false, dist_pct: -4 } } }),
      a: R.trade(stock({ ind: { month_line: { ma20: 110, above: false, dist_pct: -4 } } }), null, TH) }];
  const o = R.overview(items);
  assert.equal(o.counts.above, 1);
  assert.match(o.text, /買進：台積電（2330）/);
  assert.match(o.text, /操盤手目前空手/);
});

test("overview：今天賣出的不算持有", () => {
  const s = stock({ ind: { close: 103.5 } });
  const o = R.overview([{ s, a: R.trade(s, POS, TH) }]);
  assert.match(o.text, /操盤手目前空手/);
  assert.match(o.text, /賣出：台積電（2330）/);
});
