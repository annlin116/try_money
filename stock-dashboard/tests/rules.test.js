// 總評規則測試：node --test tests/
const test = require("node:test");
const assert = require("node:assert");
const R = require("../docs/rules.js");

const TH = { volume_confirm: 1.2, volume_burst: 1.5 };

function stock(over = {}) {
  const base = {
    code: "2330", name: "台積電", market: "TWSE", type: "台股個股", volume_partial: false,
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

test("全部符合 → 買進，理由引用數字", () => {
  const a = R.advise(stock(), undefined, TH);
  assert.equal(a.action, "買進");
  assert.equal(a.confidence, "中");
  assert.match(a.reason, /月線 100\.00（\+5\.0%）/);
  assert.match(a.reason, /籌碼 \+18\/30/);
});

test("爆大量 → 買進信心高", () => {
  assert.equal(R.advise(stock({ ind: { volume_ratio: 1.8 } }), undefined, TH).confidence, "高");
});

test("距月線 +9% → 觀望，不追高", () => {
  const a = R.advise(stock({ ind: { month_line: { ma20: 96, above: true, dist_pct: 9 } } }), undefined, TH);
  assert.equal(a.action, "觀望");
  assert.match(a.reason, /不追高/);
});

test("跌破月線但籌碼高 → 觀望，且提醒不能只靠籌碼", () => {
  const a = R.advise(stock({ ind: { month_line: { ma20: 110, above: false, dist_pct: -4.5 } }, chips: { applicable: true, total: 25, trap: { triggered: false }, components: [] } }), undefined, TH);
  assert.equal(a.action, "觀望");
  assert.equal(a.confidence, "高");
  assert.ok(a.warnings.some((w) => w.includes("不能只靠籌碼")));
  assert.match(a.trigger, /站上月線 110\.00/);
});

test("假偏多 → 不買進，觸發條件含當沖比", () => {
  const a = R.advise(stock({ chips: { applicable: true, total: 5, raw_total: 20, capped: true, trap: { triggered: true, level: "警戒" }, components: [] } }), undefined, TH);
  assert.equal(a.action, "觀望");
  assert.match(a.trigger, /當沖比降到 40%/);
  assert.ok(a.warnings[0].includes("倒貨"));
});

test("ETF 不看籌碼，只用技術面也能買進", () => {
  const a = R.advise(stock({ type: "台股ETF", chips: { applicable: false, reason: "ETF 籌碼面不適用" } }), undefined, TH);
  assert.equal(a.action, "買進");
  assert.equal(a.total, 5);
});

test("盤中量比不算數 → 觀望", () => {
  const a = R.advise(stock({ volume_partial: true }), undefined, TH);
  assert.equal(a.action, "觀望");
  assert.match(a.reason, /盤中/);
});

test("持有：跌破停損 → 賣出（高）", () => {
  const a = R.advise(stock({ ind: { close: 95 } }), { shares: 1000, cost: 100 }, TH); // 停損 100-4=96
  assert.equal(a.action, "賣出");
  assert.equal(a.confidence, "高");
  assert.match(a.reason, /停損價 96\.00/);
});

test("持有：到停利 → 減碼", () => {
  const a = R.advise(stock({ ind: { close: 105 } }), { shares: 1000, cost: 100 }, TH); // 停利 104
  assert.equal(a.action, "減碼");
});

test("持有：符合買進標準且未到停利 → 加碼", () => {
  const a = R.advise(stock({ ind: { close: 103, high_close_20: 104 } }), { shares: 1000, cost: 101 }, TH); // 停利 105、移動停利 100
  assert.equal(a.action, "加碼");
});

test("持有：月線上但不完全符合 → 持有", () => {
  const a = R.advise(stock({ ind: { close: 103, high_close_20: 104, rsi14: 72 } }), { shares: 1000, cost: 101 }, TH);
  assert.equal(a.action, "持有");
});

test("失效價取近期支撐與 2×ATR 停損較高者", () => {
  const a = R.advise(stock(), undefined, TH); // 支撐 95、停損 105-4=101
  assert.match(a.invalidate, /跌破 101\.00/);
  assert.match(a.invalidate, /近 10 日支撐/);
});

test("資料不足 → 觀望低信心，不編造", () => {
  const a = R.advise({ code: "X", market: "TWSE", ind: null }, undefined, TH);
  assert.equal(a.action, "觀望");
  assert.equal(a.confidence, "低");
});

test("整體看法計數", () => {
  const o = R.overview([stock(), stock({ code: "2303", name: "聯電", ind: { month_line: { ma20: 110, above: false, dist_pct: -4 } } })], {}, TH);
  assert.equal(o.counts.above, 1);
  assert.equal(o.counts.buys, 1);
  assert.match(o.text, /符合買進標準：台積電（2330）/);
});
