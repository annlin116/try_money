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
const POS = { shares: 1000, avg_cost: 105, buys: 1, last_buy_price: 105, reduced: false, entry_date: "2026-12-09", invested: 105000, realized: 0 };

// ---- 沒有持倉 ----
test("全部符合 → 買進 1 張", () => {
  const a = R.trade(stock(), null, TH);
  assert.equal(a.action, "買進");
  assert.deepEqual(a.exec, { type: "buy", shares: 1000 });
  assert.match(a.reason, /五日線 104\.00/);
});

test("美股買進 2 股", () => {
  const a = R.trade(stock({ market: "US", type: "美股個股", chips: { applicable: false } }), null, TH);
  assert.equal(a.exec.shares, 2);
});

test("差兩項 → 觀望，不下單", () => {
  const a = R.trade(stock({ ind: { rsi14: 72, chg5_pct: 12 } }), null, TH);
  assert.equal(a.action, "觀望");
  assert.equal(a.exec, null);
});

test("只差一項且距月線有過 → 試單半張；距月線沒過 → 觀望", () => {
  const a = R.trade(stock({ ind: { rsi14: 72 } }), null, TH);
  assert.equal(a.action, "試單");
  assert.deepEqual(a.exec, { type: "buy", shares: 500, trial: true });
  const far = R.trade(stock({ ind: { month_line: { ma20: 95, above: true, dist_pct: 10.5 } } }), null, TH);
  assert.equal(far.action, "觀望");
  assert.equal(R.trade(stock({ ind: { rsi14: 72 } }), null, TH, { trial: false }).action, "觀望");
});

test("試單之後全部符合 → 加碼補滿，不用等 1×ATR", () => {
  const r = R.applyExec(null, R.trade(stock({ ind: { rsi14: 72 } }), null, TH), stock({ ind: { rsi14: 72 } }));
  assert.equal(r.pos.trial, true);
  const a = R.trade(stock({ data_date: "2026-12-11" }), r.pos, TH);
  assert.equal(a.action, "加碼");
  assert.equal(R.applyExec(r.pos, a, stock({ data_date: "2026-12-11" })).pos.trial, false);
});

test("跌破月線但籌碼高 → 觀望並提醒", () => {
  const a = R.trade(stock({ ind: { month_line: { ma20: 110, above: false, dist_pct: -4.5 } }, chips: { applicable: true, total: 25, trap: { triggered: false }, components: [] } }), null, TH);
  assert.equal(a.action, "觀望");
  assert.ok(a.warnings.some((w) => w.includes("不能只靠籌碼")));
});

test("盤中量比不算數 → 不會全額買進", () => {
  assert.notEqual(R.trade(stock({ volume_partial: true }), null, TH).action, "買進");
});

// ---- 持倉中 ----
test("收盤跌破防守線 → 賣出全部；只跌破五日線不賣", () => {
  const a = R.trade(stock({ ind: { close: 103.5 } }), { ...POS, stop: 104 }, TH);
  assert.equal(a.action, "賣出");
  assert.deepEqual(a.exec, { type: "sell", shares: 1000 });
  // 沒有記錄防守線 → 用成本−2×ATR＝101；收 103.5 在五日線 104 下面但不賣
  assert.equal(R.trade(stock({ ind: { close: 103.5 } }), POS, TH).action, "續抱");
});

test("三段式：獲利 ≥2×ATR 拉到保本；≥4×ATR 收緊成 max(最高−1×ATR, 五日線)；只升不降", () => {
  const p = { ...POS, avg_cost: 100, last_buy_price: 100, stop: 96, peak: 100, stage: 1, buys: 3 };
  const s2 = stock({ ind: { close: 104.5, rsi14: 60, month_line: { ma20: 100, above: true, dist_pct: 4.5 } } });
  const a2 = R.trade(s2, p, TH);
  assert.equal(a2.update.stage, 2);
  assert.equal(a2.update.stop, 100);
  const s3 = stock({ ind: { close: 109, rsi14: 60, ma: { ma5: 106, ma10: 104, ma20: 100, state: "多頭排列" } } });
  const a3 = R.trade(s3, { ...p, ...a2.update, reduced: true }, TH);
  assert.equal(a3.update.stage, 3);
  assert.equal(a3.update.stop, 107);              // max(109−2, 106)
  // 隔天回落：線不往下降
  const s4 = stock({ ind: { close: 107.5, rsi14: 60, ma: { ma5: 105, ma10: 104, ma20: 100, state: "多頭排列" } } });
  const a4 = R.trade(s4, { ...p, ...a3.update, reduced: true }, TH);
  assert.equal(a4.update.stop, 107);
  assert.equal(a4.action, "續抱");
  // 再隔天跌破 → 賣
  assert.equal(R.trade(stock({ ind: { close: 106.5 } }), { ...p, ...a4.update, reduced: true }, TH).action, "賣出");
});

test("距月線 >+12% 也進入第三段", () => {
  const p = { ...POS, avg_cost: 104, stop: 100, peak: 104, stage: 1, reduced: true };
  const a = R.trade(stock({ ind: { close: 105, month_line: { ma20: 93, above: true, dist_pct: 12.9 } } }), p, TH);
  assert.equal(a.update.stage, 3);
});

test("買進時記錄進場價−2×ATR 為防守線", () => {
  const s = stock();
  const r = R.applyExec(null, R.trade(s, null, TH), s);
  assert.equal(r.pos.stop, 101);
  assert.equal(r.pos.stage, 1);
});

test("買進當天跌破五日線不賣", () => {
  const a = R.trade(stock({ ind: { close: 103.5 } }), { ...POS, entry_date: "2026-12-10" }, TH);
  assert.equal(a.action, "續抱");
});

test("漲到成本＋2×ATR → 減碼半張，之後不重複減碼", () => {
  const s = stock({ ind: { close: 109.5, ma: { ma5: 107, ma10: 105, ma20: 100, state: "多頭排列" } } });
  const a = R.trade(s, POS, TH);
  assert.equal(a.action, "減碼");
  assert.equal(a.exec.shares, 500);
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
  const a = R.trade(stock({ ind: { close: 103, rsi14: 78 } }), { ...POS, stop: 104 }, TH);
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

test("sim：首次執行回測，跌破防守線賣出，回到觀望；重跑不重複記帳", () => {
  const watch = { thresholds: { ...TH, params: { exec_at: "close" } }, generated_at: "2026-12-12T22:00+08:00",
    stocks: [{ code: "2330", name: "台積電", market: "TWSE", type: "台股個股", ind: { close: 101 } }] };
  const snapshots = { "2330": [
    snap("2026-12-08", 103, 104, { rsi14: 45, chg5_pct: 12 }),   // 差兩項 → 觀望
    snap("2026-12-09", 105, 104),                  // 買進
    snap("2026-12-10", 105.5, 104.5),              // 續抱
    snap("2026-12-11", 100.5, 104.6),              // 跌破進場價−2×ATR＝101 → 賣出
    snap("2026-12-14", 101, 103, { rsi14: 45, chg5_pct: 12 }),   // 週一，空手 → 觀望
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
  const o = R.overview([{ s, a: R.trade(s, { ...POS, stop: 104 }, TH) }]);
  assert.match(o.text, /操盤手目前空手/);
  assert.match(o.text, /賣出：台積電（2330）/);
});

test("存股：跌破五日線不賣，只續抱", () => {
  const s = stock({ style: "存股", ind: { close: 103.5 } });
  const a = R.trade(s, POS, TH);
  assert.equal(a.action, "續抱");
  assert.equal(a.exec, null);
});

test("存股：空手且全符合 → 加碼（開始存），不是買進", () => {
  const a = R.trade(stock({ style: "存股" }), null, TH);
  assert.equal(a.action, "加碼");
  assert.equal(a.exec.type, "buy");
});

test("存股：離上次買價不到 1×ATR 不加碼；跌超過 1×ATR 也能加碼；沒有 3 次上限", () => {
  const s = stock({ style: "存股" });
  const near = { ...POS, last_buy_price: s.ind.close - 0.5, buys: 5 };
  assert.equal(R.trade(s, near, TH).action, "續抱");
  const dip = { ...POS, last_buy_price: s.ind.close + 5, avg_cost: s.ind.close + 5, buys: 5 };
  assert.equal(R.trade(s, dip, TH).action, "加碼");
});

test("存股：漲到均價＋2×ATR 減碼一半", () => {
  const s = stock({ style: "存股" });
  const p = { ...POS, avg_cost: s.ind.close - 2.5 * s.ind.atr14 };
  const a = R.trade(s, p, TH);
  assert.equal(a.action, "減碼");
  assert.equal(a.exec.shares, 500);
});

const SIM = require("../pipeline/sim.js");
const MUW = { thresholds: { ...TH, params: { exec_at: "close" } }, stocks: [{ code: "MU", name: "美光", type: "美股個股", market: "US" }] };
const mkSnap = (date, close, ma5) => ({ date, ind: { ...stock().ind, close, ma: { ...stock().ind.ma, ma5 } }, chips: { applicable: false } });
const MUS = { MU: [mkSnap("2026-12-15", 700, 690), mkSnap("2026-12-16", 739.65, 720), mkSnap("2026-12-17", 745, 730), mkSnap("2026-12-18", 725, 735)] };
const ADD = { id: "m1", op: "add", code: "MU", date: "2026-12-16", price: 739.65, units: 1 };

test("手動新增：取代回測紀錄、只套用一次、之後照規則重跑", () => {
  let st = SIM.run({ watch: MUW, snapshots: MUS, state: null, now: "t1", manual: [ADD] });
  const mu = st.trades.filter((t) => t.code === "MU");
  assert.equal(mu[0].date, "2026-12-16");
  assert.equal(mu[0].manual_id, "m1");
  assert.equal(mu[0].shares, 2);
  assert.equal(mu.at(-1).action, "賣出");          // 12/18 收盤跌破五日線
  const n = st.trades.length;
  st = SIM.run({ watch: MUW, snapshots: MUS, state: st, now: "t2", manual: [ADD] });
  assert.equal(st.trades.length, n);
});

test("手動新增：價格日期留空用最近收盤；可指定股數", () => {
  const st = SIM.run({ watch: MUW, snapshots: MUS, state: null, now: "t1",
    manual: [{ id: "m2", op: "add", code: "MU", date: null, price: null, shares: 5 }] });
  const p = st.positions.MU;
  assert.equal(p.entry_date, "2026-12-18");
  assert.equal(p.avg_cost, 725);
  assert.equal(p.shares, 5);
  assert.equal(p.buys, 1);
});

test("刪除：從 config 拿掉 add 會撤銷那筆和之後的紀錄；remove 會刪掉目前持倉", () => {
  const add = { ...ADD, date: "2026-12-17", price: 745 };
  let st = SIM.run({ watch: MUW, snapshots: MUS, state: null, now: "t1", manual: [add] });
  st = SIM.run({ watch: MUW, snapshots: MUS, state: st, now: "t2", manual: [] });
  assert.equal(st.trades.filter((t) => t.code === "MU" && t.date >= "2026-12-17").length, 0);
  assert.equal(st.positions.MU, undefined);
  assert.ok(!st.manual_applied.includes("m1"));
  const snaps = { MU: [mkSnap("2026-12-17", 745, 730), mkSnap("2026-12-18", 750, 735)] };
  let s2 = SIM.run({ watch: MUW, snapshots: snaps, state: null, now: "t1", manual: [{ ...add }] });
  assert.ok(s2.positions.MU);
  s2 = SIM.run({ watch: MUW, snapshots: snaps, state: s2, now: "t2", manual: [{ ...add }, { id: "r1", op: "remove", code: "MU" }] });
  assert.equal(s2.positions.MU, undefined);
});

test("美股加碼、減碼各 1 股；部位不大於減碼量就不減碼", () => {
  const us = { market: "US", type: "美股個股", chips: { applicable: false } };
  const s = stock({ ...us, ind: { rsi14: 78 } });
  assert.equal(R.trade(s, { ...POS, shares: 2 }, TH).exec.shares, 1);
  assert.notEqual(R.trade(s, { ...POS, shares: 1 }, TH).action, "減碼");
  const p = { ...POS, shares: 2, avg_cost: 103, last_buy_price: 103 };
  const a = R.trade(stock({ ...us, ind: { close: 105, atr14: 1.5 } }), p, TH);
  assert.equal(a.action, "加碼");
  assert.equal(a.exec.shares, 1);
});

test("帳本版本不同 → 整本重新回測", () => {
  const st = SIM.run({ watch: MUW, snapshots: MUS, state: { version: 1, positions: { MU: { shares: 4 } }, trades: [], rounds: [], last: {}, processed: { MU: "2026-12-18" } }, now: "t", manual: [ADD] });
  assert.equal(st.version, 9);
  assert.equal(st.trades.find((t) => t.manual_id === "m1").shares, 2);
});

// ---- 回測與體檢數字 ----
const BT = require("../docs/backtest.js");

test("體檢數字：勝率、賺賠比、期望值", () => {
  const rounds = [{ pnl: 100, pct: 10 }, { pnl: 50, pct: 6 }, { pnl: -40, pct: -4 }, { pnl: -20, pct: -2 }];
  const m = BT.metrics(rounds, null);
  assert.equal(m.win_rate, 50);
  assert.equal(m.avg_win_pct, 8);
  assert.equal(m.avg_loss_pct, 3);
  assert.ok(Math.abs(m.payoff - 8 / 3) < 1e-9);
  assert.ok(Math.abs(m.expectancy_pct - (0.5 * 8 - 0.5 * 3)) < 1e-9);
});

test("累計損益曲線與最大回撤：含未實現損益，報酬率用最多同時投入的金額", () => {
  const trades = [
    { date: "d1", code: "A", market: "TWSE", action: "買進", price: 100, shares: 10 },
    { date: "d4", code: "A", market: "TWSE", action: "賣出", price: 95, shares: 10, pnl: -50 },
  ];
  const closes = { A: { d1: 100, d2: 120, d3: 90, d4: 95 } };
  const eq = BT.equityCurve(trades, closes, ["d1", "d2", "d3", "d4"]);
  assert.deepEqual(eq.TW.map((p) => p.value), [0, 200, -100, -50]);
  assert.equal(BT.maxDrawdown(eq.TW).amount, 300);   // +200 → −100
  const m = BT.metrics([], eq);
  assert.equal(m.by_market.TW.peak_invested, 1000);
  assert.equal(m.by_market.TW.return_pct, -5);
});

test("回測：日期區間、市場篩選、籌碼超出範圍會略過", () => {
  const cols = ["date", "close", "ma5", "ma10", "ma20", "ma_state", "turned_bull", "above_month", "month_dist",
    "volume_ratio", "rsi14", "atr14", "chg5_pct", "chip"];
  const row = (d, c, chip) => [d, c, c - 1, c - 3, c - 5, "多頭排列", 0, 1, 5, 1.3, 60, 2, 4, chip];
  const history = { cols, stocks: {
    "2330": { name: "台積電", market: "TWSE", type: "台股個股", rows: [row("2026-01-02", 105, 0), row("2026-01-05", 106, [18, 0]), row("2026-01-06", 90, [18, 0])] },
    NVDA: { name: "NVIDIA", market: "US", type: "美股個股", rows: [row("2026-01-02", 105, 0)] },
  } };
  const r = BT.backtest({ history, from: "2026-01-01", to: "2026-12-31", th: TH, params: { exec_at: "close" }, market: "TW",
    includeCore: true });
  assert.deepEqual(r.trades.map((t) => t.action), ["買進", "賣出"]);   // 第一天沒籌碼 → 略過籌碼條件仍全符合買進；90 跌破 101 賣出
  assert.equal(r.chip.skipped, 1);
  assert.equal(r.metrics.rounds, 1);
  assert.ok(r.metrics.by_market.TW.return_pct < 0);
  assert.equal(r.trades.filter((t) => t.code === "NVDA").length, 0);
  const narrow = BT.backtest({ history, from: "2026-01-05", to: "2026-01-05", th: TH, params: { exec_at: "close" }, market: "all",
    includeCore: true });
  assert.equal(narrow.trades.length, 1);
});

// ---- 週末與一天一次 ----
test("sim：週末的快照不交易", () => {
  const snaps = { MU: [mkSnap("2026-12-18", 745, 730), mkSnap("2026-12-19", 700, 735), mkSnap("2026-12-21", 750, 735)] };
  const st = SIM.run({ watch: MUW, snapshots: snaps, state: null, now: "t", manual: [{ ...ADD, date: "2026-12-18", price: 745 }] });
  assert.equal(st.trades.filter((t) => t.date === "2026-12-19").length, 0);
  assert.ok(st.positions.MU);                       // 週六 700 跌破也不賣，週一 750 續抱
});

test("sim：手動新增選到週日 → 改成週五；同一天規則不再成交第二次", () => {
  const snaps = { MU: [mkSnap("2026-12-17", 745, 730), mkSnap("2026-12-18", 750, 735)] };
  const st = SIM.run({ watch: MUW, snapshots: snaps, state: null, now: "t",
    manual: [{ id: "s1", op: "add", code: "MU", date: "2026-12-20", price: 748, shares: 2 }] });
  const mu = st.trades.filter((t) => t.code === "MU");
  assert.equal(mu.length, 1);
  assert.equal(mu[0].date, "2026-12-18");
  assert.equal(new Set(st.trades.map((t) => t.code + t.date)).size, st.trades.length);
});

test("回測：週末列略過", () => {
  const cols = ["date", "close", "ma5", "ma10", "ma20", "ma_state", "turned_bull", "above_month", "month_dist",
    "volume_ratio", "rsi14", "atr14", "chg5_pct", "chip"];
  const row = (d, c) => [d, c, c - 1, c - 3, c - 5, "多頭排列", 0, 1, 5, 1.3, 60, 2, 4, 0];
  const history = { cols, stocks: { NVDA: { name: "NVIDIA", market: "US", type: "美股個股", rows: [row("2026-12-19", 105), row("2026-12-21", 105)] } } };
  const r = BT.backtest({ history, from: "2026-12-01", to: "2026-12-31", th: TH, params: { exec_at: "close" }, market: "all", includeCore: true });
  assert.deepEqual(r.dates, ["2026-12-21"]);
  assert.equal(r.trades[0].date, "2026-12-21");
});

// ---- 不認賠模式 ----
test("不認賠：虧損時跌破進場價−2×ATR 也不賣；到保本以上才會出場", () => {
  const p = { ...POS, stop: 101, stage: 1 };
  assert.equal(R.trade(stock({ ind: { close: 95 } }), p, TH).action, "賣出");
  assert.notEqual(R.trade(stock({ ind: { close: 95 } }), p, TH, { hold_losers: true }).action, "賣出");
  // 設定也可以寫在 thresholds.params（config 的 trader_params）
  assert.notEqual(R.trade(stock({ ind: { close: 95 } }), p, { ...TH, params: { hold_losers: true } }).action, "賣出");
  // 到了第二段（保本）之後，跌破成本照樣出場
  const p2 = { ...POS, avg_cost: 100, stop: 100, stage: 2, reduced: true };
  assert.equal(R.trade(stock({ ind: { close: 99 } }), p2, TH, { hold_losers: true }).action, "賣出");
});

test("體檢數字：沒賣的持股按最後收盤算進勝率", () => {
  const open = BT.openRound("X", { realized: 0, avg_cost: 100, shares: 10, invested: 1000, entry_date: "d" }, 60);
  assert.equal(open.pct, -40);
  const m = BT.metrics([{ pnl: 50, pct: 5 }], null, [open]);
  assert.equal(m.rounds, 2);
  assert.equal(m.open, 1);
  assert.equal(m.win_rate, 50);
});

// ---- 爆量要收紅、手續費 ----
test("爆大量收黑K → 量比那條不算；收紅才算；一般量能確認不管紅黑", () => {
  const red = R.trade(stock({ ind: { red: true } }), null, TH);
  assert.equal(red.action, "買進");
  const black = R.trade(stock({ ind: { red: false, volume_ratio: 1.8 } }), null, TH);
  assert.notEqual(black.action, "買進");
  assert.match(black.checks.find((c) => c.key === "vol").miss, /收黑K/);
  assert.equal(R.trade(stock({ ind: { red: false, volume_ratio: 1.8 } }), null, TH, { vol_red: false }).action, "買進");
  assert.equal(R.trade(stock({ ind: { red: false, volume_ratio: 1.3 } }), null, TH).action, "買進");
  assert.ok(R.signalTags(stock({ ind: { red: false, volume_ratio: 1.8 } }), TH).some((t) => /爆量收黑/.test(t.text)));
});

test("手續費：0.1425%×折數、每筆最低；賣出另收證交稅（個股 0.3%、ETF 0.1%）；可分開關", () => {
  const c = { fees: true, fee_discount: 10, fee_min: 20, us_fee_pct: 0 };
  const tw = stock(), etf = stock({ type: "台股ETF" });
  assert.equal(R.tradeCost(tw, c, "buy", 105000), 149);
  assert.equal(R.tradeCost(tw, c, "sell", 105000), 149 + 315);
  assert.equal(R.tradeCost(etf, c, "sell", 105000), 149 + 105);
  assert.equal(R.tradeCost(tw, { ...c, fee_discount: 2.8 }, "buy", 5000), 20);   // 最低 20
  assert.equal(R.tradeCost(stock({ market: "US", type: "美股個股" }), c, "sell", 1000), 0);
  assert.equal(R.tradeCost(tw, { ...c, fees: false, tax: false }, "sell", 105000), 0);
  assert.equal(R.tradeCost(tw, { ...c, fees: false }, "sell", 105000), 315);            // 只算稅
  assert.equal(R.tradeCost(tw, { ...c, tax: false }, "sell", 105000), 149);             // 只算手續費
  // 國泰網路下單：2.8 折、最低 1 元
  const cathay = { fees: true, tax: true, fee_discount: 2.8, fee_min: 1 };
  assert.equal(R.tradeCost(tw, cathay, "buy", 105000), 41);
  assert.equal(R.tradeCost(tw, cathay, "buy", 500), 1);
});

test("手續費進到每輪損益（預設國泰）：買 105、賣 105 → 小賠", () => {
  const s = stock();
  const b = R.applyExec(null, R.trade(s, null, TH), s);
  assert.equal(b.record.fee, 41);
  const sell = { action: "賣出", why: "x", exec: { type: "sell", shares: 1000 }, costs: R.trade(s, null, TH).costs };
  const r = R.applyExec(b.pos, sell, stock({ data_date: "2026-12-11" }));
  assert.equal(r.record.round.pnl, -(41 + 41 + 315));
});

test("持股中檢查清單：賣出／減碼／加碼條件與是否達到", () => {
  const p = { ...POS, stop: 104, stage: 1 };
  const hc = R.holdChecks(stock({ ind: { close: 103.5 } }), p, TH);
  assert.deepEqual(hc.map((c) => c.key), ["sell", "stage", "reduce", "add"]);
  assert.equal(hc.find((c) => c.key === "sell").hit, true);
  const rich = R.holdChecks(stock({ ind: { close: 110, rsi14: 60 } }), { ...POS, stop: 101 }, TH);
  assert.equal(rich.find((c) => c.key === "reduce").hit, true);    // 105＋2×2＝109
  assert.equal(rich.find((c) => c.key === "sell").hit, false);
  const core = R.holdChecks(stock({ style: "存股" }), POS, TH);
  assert.deepEqual(core.map((c) => c.key), ["reduce", "add"]);
  assert.equal(R.holdChecks(stock(), null, TH).length, 0);
});


// ---- 隔天開盤成交、硬停損、大盤濾網 ----
test("隔天開盤成交：收盤判斷買進，下一個交易日用開盤價成交；進場價−2×ATR 從開盤價算", () => {
  const s1 = stock({ data_date: "2026-12-10" });
  const d1 = R.step(s1, null, null, TH);
  assert.equal(d1.records.length, 0);
  assert.equal(d1.pending.action, "買進");
  const s2 = stock({ data_date: "2026-12-11", ind: { open: 106, close: 107 } });
  const d2 = R.step(s2, d1.pos, d1.pending, TH);
  assert.equal(d2.records[0].action, "買進");
  assert.equal(d2.records[0].price, 106);
  assert.equal(d2.records[0].date, "2026-12-11");
  assert.equal(d2.records[0].decided, "2026-12-10");
  assert.equal(d2.pos.stop, 102);                     // 106 − 2×2
  assert.equal(d2.pos.entry_date, "2026-12-11");
  // exec_at=close 時當天收盤成交
  const c = R.step(s1, null, null, TH, { exec_at: "close" });
  assert.equal(c.records[0].price, 105);
});

test("隔天開盤成交：賣出單用隔天開盤價、賣光全部股數", () => {
  const p = { ...POS, stop: 104 };
  const d1 = R.step(stock({ data_date: "2026-12-10", ind: { close: 103.5 } }), p, null, TH);
  assert.equal(d1.pending.action, "賣出");
  assert.ok(d1.pos);                                   // 今晚還抱著
  const d2 = R.step(stock({ data_date: "2026-12-11", ind: { open: 102, close: 101 } }), d1.pos, d1.pending, TH);
  assert.equal(d2.records[0].action, "賣出");
  assert.equal(d2.records[0].price, 102);
  assert.equal(d2.pos, null);
});

test("硬停損 −10%：ATR 停損比 10% 寬時，改守成本−10%", () => {
  const p = { ...POS, avg_cost: 100, stop: 84, stage: 1 };   // 2×ATR 停損很寬
  assert.notEqual(R.trade(stock({ ind: { close: 89 } }), p, TH).action, "賣出");
  assert.equal(R.trade(stock({ ind: { close: 89 } }), p, TH, { max_loss_pct: 10 }).action, "賣出");
  assert.notEqual(R.trade(stock({ ind: { close: 91 } }), p, TH, { max_loss_pct: 10 }).action, "賣出");
});

test("大盤濾網：大盤跌破月線時全部符合也不開新倉；持股照常、存股不受影響", () => {
  const weak = stock({ market_weak: true });
  assert.equal(R.trade(weak, null, TH).action, "買進");                       // 沒開濾網
  const a = R.trade(weak, null, TH, { mkt_filter: true });
  assert.equal(a.action, "觀望");
  assert.match(a.why, /大盤/);
  assert.notEqual(R.trade(stock({ market_weak: true, ind: { close: 110, rsi14: 60 } }), { ...POS, stop: 101 }, TH, { mkt_filter: true }).action, "觀望");
  assert.equal(R.trade(stock({ style: "存股", market_weak: true }), null, TH, { mkt_filter: true }).action, "加碼");
});

test("回測：預設隔天開盤成交；最後一天的訊號列為未成交", () => {
  const cols = ["date", "close", "ma5", "ma10", "ma20", "ma_state", "turned_bull", "above_month", "month_dist",
    "volume_ratio", "rsi14", "atr14", "chg5_pct", "chip", "red", "open"];
  const row = (d, c, o) => [d, c, c - 1, c - 3, c - 5, "多頭排列", 0, 1, 5, 1.3, 60, 2, 4, 0, 1, o];
  const history = { cols, stocks: { NVDA: { name: "NVIDIA", market: "US", type: "美股個股", rows: [row("2026-12-17", 105, 104), row("2026-12-18", 106, 105.5)] } } };
  const r = BT.backtest({ history, from: "2026-12-01", to: "2026-12-31", th: TH, params: {}, market: "all", includeCore: true });
  assert.equal(r.trades[0].date, "2026-12-18");
  assert.equal(r.trades[0].price, 105.5);
  const r2 = BT.backtest({ history, from: "2026-12-01", to: "2026-12-17", th: TH, params: {}, market: "all", includeCore: true });
  assert.equal(r2.trades.length, 0);
  assert.equal(r2.unfilled[0].action, "買進");
});

test("sim：掛單跨日成交、重跑不重複", () => {
  const W2 = { thresholds: TH, stocks: [{ code: "MU", name: "美光", type: "美股個股", market: "US" }] };
  const sn = (d, c, o) => ({ date: d, ind: { ...stock().ind, close: c, open: o }, chips: { applicable: false } });
  let st = SIM.run({ watch: W2, snapshots: { MU: [sn("2026-12-17", 105, 104)] }, state: null, now: "t1", manual: [] });
  assert.equal(st.trades.length, 0);
  assert.equal(st.pending.MU.action, "買進");
  assert.equal(st.last.MU.pending, "買進");
  const snaps = { MU: [sn("2026-12-17", 105, 104), sn("2026-12-18", 106, 105.5)] };
  st = SIM.run({ watch: W2, snapshots: snaps, state: st, now: "t2", manual: [] });
  assert.equal(st.trades.length, 1);
  assert.equal(st.trades[0].price, 105.5);
  st = SIM.run({ watch: W2, snapshots: snaps, state: st, now: "t3", manual: [] });
  assert.equal(st.trades.length, 1);
});

test("回測：已實現／未實現分開算", () => {
  const cols = ["date", "close", "ma5", "ma10", "ma20", "ma_state", "turned_bull", "above_month", "month_dist",
    "volume_ratio", "rsi14", "atr14", "chg5_pct", "chip", "red", "open"];
  const row = (d, c) => [d, c, c - 1, c - 3, c - 5, "多頭排列", 0, 1, 5, 1.3, 60, 2, 4, 0, 1, c];
  const history = { cols, stocks: { NVDA: { name: "NVIDIA", market: "US", type: "美股個股", rows: [row("2026-12-16", 105), row("2026-12-17", 105), row("2026-12-18", 108)] } } };
  const r = BT.backtest({ history, from: "2026-12-01", to: "2026-12-31", th: TH, params: {}, market: "all", includeCore: true });
  assert.equal(r.split.US.realized, 0);
  assert.equal(r.split.US.unrealized, 6);   // 12/17 開盤 105 買 2 股，收 108
  assert.equal(r.positions.NVDA.shares, 2);
});


test("手動新增留空的日期價格：第一次決定後記住，改版重算也不會變成重算當天", () => {
  const W2 = { thresholds: { ...TH, params: { exec_at: "close" } }, stocks: [{ code: "VT", name: "VT", type: "美股ETF", style: "存股", market: "US" }] };
  const sn = (d, c) => ({ date: d, ind: { ...stock().ind, close: c, open: c }, chips: { applicable: false } });
  const m = [{ id: "vt", op: "add", code: "VT", date: null, price: null, shares: 2 }];
  let st = SIM.run({ watch: W2, snapshots: { VT: [sn("2026-12-17", 148), sn("2026-12-18", 150)] }, state: null, now: "t1", manual: m });
  assert.equal(st.positions.VT.avg_cost, 150);
  st.version = 1;   // 模擬改版 → 整本重算，這時最新收盤已經變了
  st = SIM.run({ watch: W2, snapshots: { VT: [sn("2026-12-18", 150), sn("2026-12-21", 155)] }, state: st, now: "t2", manual: m });
  assert.equal(st.trades.find((x) => x.manual_id === "vt").date, "2026-12-18");
  assert.equal(st.trades.find((x) => x.manual_id === "vt").price, 150);
});

// ---- 冷卻期 ----
test("冷卻期：單檔虧損出場後 5 個交易日內不買回（週末不算）", () => {
  const P = { cool_stock_days: 5, cool_mkt_days: 0 };
  const g = R.newGuard();
  R.guardRecord(g, { action: "賣出", code: "2330", market: "TWSE", date: "2026-12-17", round: { pnl: -100 } }, TH, P);
  assert.match(R.guardBlock(g, stock({ code: "2330", data_date: "2026-12-24" }), TH, P), /不再買回/);   // 第 5 個交易日
  assert.equal(R.guardBlock(g, stock({ code: "2330", data_date: "2026-12-25" }), TH, P), null);
  assert.equal(R.guardBlock(g, stock({ code: "2454", data_date: "2026-12-18" }), TH, P), null);       // 別檔不受影響
  // 賺錢出場不冷卻
  const g2 = R.newGuard();
  R.guardRecord(g2, { action: "賣出", code: "2330", market: "TWSE", date: "2026-12-17", round: { pnl: 100 } }, TH, P);
  assert.equal(R.guardBlock(g2, stock({ code: "2330", data_date: "2026-12-18" }), TH, P), null);
});

test("冷卻期：5 個交易日內 2 筆虧損出場 → 同市場暫停開新倉 5 個交易日；美股不受台股影響", () => {
  const P = { cool_stock_days: 0, cool_mkt_days: 5, cool_mkt_n: 2, cool_mkt_window: 5 };
  const g = R.newGuard();
  const loss = (code, date) => R.guardRecord(g, { action: "賣出", code, market: "TWSE", date, round: { pnl: -1 } }, TH, P);
  loss("2330", "2026-12-14");
  assert.equal(R.guardBlock(g, stock({ code: "3037", data_date: "2026-12-15" }), TH, P), null);   // 只有 1 筆
  loss("2454", "2026-12-17");
  assert.match(R.guardBlock(g, stock({ code: "3037", data_date: "2026-12-18" }), TH, P), /暫停開新倉/);
  assert.equal(R.guardBlock(g, stock({ code: "3037", data_date: "2026-12-25" }), TH, P), null);   // 12/24 之後解除
  assert.equal(R.guardBlock(g, stock({ code: "NVDA", market: "US", data_date: "2026-12-18" }), TH, P), null);
  // 被擋時：全部符合也只能觀望，原因寫清楚
  const a = R.trade(stock({ block_new: "近期連續停損，台股暫停開新倉到 12/24" }), null, TH);
  assert.equal(a.action, "觀望");
  assert.match(a.why, /暫停開新倉/);
});

test("回測：冷卻期會擋掉虧損出場後的重新買進", () => {
  const cols = ["date", "close", "ma5", "ma10", "ma20", "ma_state", "turned_bull", "above_month", "month_dist",
    "volume_ratio", "rsi14", "atr14", "chg5_pct", "chip", "red", "open"];
  const row = (d, c) => [d, c, 104, 102, 100, "多頭排列", 0, 1, 5, 1.3, 60, 2, 4, 0, 1, c];
  // 12/14 買進訊號 → 12/15 開盤 105 成交；12/16 收 99 跌破 101 → 12/17 開盤賣出；12/17、12/18 又全部符合
  const rows = [row("2026-12-14", 105), row("2026-12-15", 105), row("2026-12-16", 99), row("2026-12-17", 105), row("2026-12-18", 105), row("2026-12-21", 105)];
  rows[3][15] = 100;   // 12/17 開盤 100 賣出 → 虧損出場
  const history = { cols, stocks: { NVDA: { name: "NVIDIA", market: "US", type: "美股個股", rows } } };
  const run = (p) => BT.backtest({ history, from: "2026-12-01", to: "2026-12-31", th: TH, params: p, market: "all", includeCore: true });
  const off = run({ cool_stock_days: 0 }), on = run({ cool_stock_days: 5 });
  assert.ok(off.trades.filter((t) => t.action === "買進").length >= 2);
  assert.equal(on.trades.filter((t) => t.action === "買進").length, 1);
});

// ---- 台股盤中成交 ----
const TWW = (live) => ({ thresholds: TH, generated_at: "2026-12-24T10:31+08:00", stocks: [
  { code: "2330", name: "台積電", type: "台股個股", market: "TWSE", ...live }] });
const snapTW = (d, c, extra = {}) => ({ date: d, ind: { ...stock().ind, close: c, open: c, ...extra }, chips: { applicable: true, total: 20, trap: { triggered: false } } });

test("盤中：跌破防守線用目前價格當場賣出；同一天之後的盤中和晚上都不再交易", () => {
  const base = { version: 9, positions: { "2330": { ...POS, stop: 104, entry_date: "2026-12-10" } }, trades: [], rounds: [], last: {}, processed: { "2330": "2026-12-23" }, pending: {} };
  const live = (px, t) => ({ data_kind: "盤中", data_date: "2026-12-24", data_time: `2026-12-24T${t}+08:00`, ind: { ...stock().ind, close: px, open: 105 }, chips: { applicable: true, total: 20 } });
  let st = SIM.run({ watch: TWW(live(103, "10:31")), snapshots: { "2330": [] }, state: base, now: "t1", manual: [] });
  assert.equal(st.trades.length, 1);
  assert.equal(st.trades[0].action, "賣出");
  assert.equal(st.trades[0].price, 103);
  assert.equal(st.trades[0].exec_at, "intraday");
  assert.equal(st.positions["2330"], undefined);
  assert.equal(st.last["2330"].intraday, true);
  st = SIM.run({ watch: TWW(live(108, "12:31")), snapshots: { "2330": [] }, state: st, now: "t2", manual: [] });   // 中午漲回、全部符合也不買回
  assert.equal(st.trades.length, 1);
  st = SIM.run({ watch: TWW({ data_kind: "收盤", data_date: "2026-12-24" }), snapshots: { "2330": [snapTW("2026-12-24", 108)] }, state: st, now: "t3", manual: [] });
  assert.equal(st.trades.length, 1);                 // 晚上也不再判斷這一天
  assert.equal(st.processed["2330"], "2026-12-24");
});

test("盤中：昨晚的掛單用今天開盤價成交，晚上照常用收盤判斷", () => {
  const base = { version: 9, positions: {}, trades: [], rounds: [], last: {}, processed: { "2330": "2026-12-23" },
    pending: { "2330": { decided: "2026-12-23", action: "買進", why: "x", exec: { type: "buy", shares: 1000 }, costs: { fees: false }, atr: 2 } } };
  const live = { data_kind: "盤中", data_date: "2026-12-24", data_time: "2026-12-24T10:31+08:00",
    ind: { ...stock().ind, close: 107, open: 106, volume_ratio: 0.3, volume_ratio_est: 0.6, volume_frac: 0.52 }, chips: { applicable: true, total: 20 } };
  let st = SIM.run({ watch: TWW(live), snapshots: { "2330": [] }, state: base, now: "t1", manual: [] });
  assert.equal(st.trades.length, 1);
  assert.equal(st.trades[0].price, 106);
  assert.equal(st.trades[0].exec_at, "open");
  assert.equal(st.pending["2330"], undefined);
  assert.deepEqual(st.last["2330"].filled, ["買進"]);
  st = SIM.run({ watch: TWW({ data_kind: "收盤", data_date: "2026-12-24" }), snapshots: { "2330": [snapTW("2026-12-24", 99, { ma: { ...stock().ind.ma, ma5: 104 } })] }, state: st, now: "t2", manual: [] });
  assert.equal(st.trades.length, 1);                 // 進場當天不賣
  assert.equal(st.last["2330"].intraday, undefined);   // 晚上是收盤判斷
  assert.ok(st.positions["2330"]);
});

test("盤中：預估量比夠就能買（盤中累計量本身還不夠）", () => {
  const s = stock({ volume_partial: true, ind: { volume_ratio: 0.7, volume_ratio_est: 1.35, volume_frac: 0.52 } });
  assert.equal(R.trade(s, null, TH).action, "買進");
  assert.notEqual(R.trade(stock({ volume_partial: true, ind: { volume_ratio: 0.7 } }), null, TH).action, "買進");   // 沒有預估值就等收盤
  assert.notEqual(R.trade(stock({ volume_partial: true, ind: { volume_ratio: 0.5, volume_ratio_est: 0.96 } }), null, TH).action, "買進");
});
