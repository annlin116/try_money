"""籌碼評分測試：每條規則的給分、不給分、資料不足、封頂。"""
from pipeline import chipscore as cs

D = ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"]
CFG = cs.DEFAULTS


def bars(closes, vol=10000):
    return {d: {"close": c, "volume": vol} for d, c in zip(D, closes)}


FLAT = bars([100] * 7)


def insti(*rows):
    return {d: {"foreign": f, "trust": t, "dealer": 0} for d, (f, t) in zip(D[-len(rows):], rows)}


# ---- 法人 ----
def test_insti_both_buy_15():
    c = cs.score_insti(D, insti((-5, 3), (100, 50)))
    assert c["score"] == 15 and "投信剛轉買" not in c["flags"]  # 前一天投信 +3 是買超，不算剛轉買


def test_insti_streak_10_and_single_8():
    assert cs.score_insti(D, insti((10, -1), (10, -1), (10, -1)))["score"] == 10
    assert cs.score_insti(D, insti((-10, -1), (-10, -1), (10, -1)))["score"] == 8


def test_insti_trust_just_turned():
    c = cs.score_insti(D, insti((0, -20), (-5, 30)))
    assert c["score"] == 8 and "投信剛轉買" in c["flags"]


def test_insti_missing():
    c = cs.score_insti(D, {})
    assert c["score"] == 0 and c["insufficient"]


# ---- 融資減肥 ----
def margin_series(start, todays):
    out, prev = {}, start
    for d, t in zip(D[-len(todays):], todays):
        out[d] = {"prev": prev, "today": t}
        prev = t
    return out


def test_margin_clean_6():
    m = margin_series(1000, [990, 980, 985, 970, 960])  # -4%，4/5 天減少
    c = cs.score_margin(D, m, {d: 100 for d in D}, CFG)
    assert c["score"] == 6, c


def test_margin_price_crash_not_clean():
    m = margin_series(1000, [990, 980, 975, 970, 960])
    closes = {d: c for d, c in zip(D, [100, 100, 98, 95, 93, 91, 90])}  # 股價 -10%
    c = cs.score_margin(D, m, closes, CFG)
    assert c["score"] == 0 and any("斷頭" in f for f in c["flags"])


def test_margin_small_drop_no_score():
    m = margin_series(1000, [995, 990, 992, 985, 980])  # -2%
    assert cs.score_margin(D, m, {d: 100 for d in D}, CFG)["score"] == 0


def test_margin_gap_is_insufficient():
    m = margin_series(1000, [990, 980, 985, 970, 960])
    del m[D[-3]]
    assert cs.score_margin(D, m, {d: 100 for d in D}, CFG)["insufficient"]


# ---- 千張大戶 ----
def test_tdcc():
    assert cs.score_tdcc([("20261204", 70.1), ("20261211", 70.3)])["score"] == 4
    assert cs.score_tdcc([("20261204", 70.3), ("20261211", 70.3)])["score"] == 0
    assert cs.score_tdcc([("20261211", 70.3)])["insufficient"]


# ---- 借券 ----
def test_sbl_two_day_drop_5():
    s = {D[-3]: 1_000_000, D[-2]: 990_000, D[-1]: 975_000}  # 連 2 天、-2.5%
    assert cs.score_sbl(D, s, CFG)["score"] == 5


def test_sbl_drop_too_small():
    s = {D[-3]: 1_000_000, D[-2]: 995_000, D[-1]: 990_000}  # -1%
    assert cs.score_sbl(D, s, CFG)["score"] == 0


def test_sbl_one_day_only():
    s = {D[-3]: 1_000_000, D[-2]: 1_010_000, D[-1]: 900_000}
    c = cs.score_sbl(D, s, CFG)
    assert c["score"] == 0 and "連續減少 1 天" in c["evidence"]


# ---- 封頂 ----
def full_inputs():
    i = insti((10, 10), (10, 10), (500, 100))
    m = margin_series(1000, [990, 980, 985, 970, 960])
    s = {D[-3]: 1_000_000, D[-2]: 990_000, D[-1]: 975_000}
    t = [("20261204", 70.1), ("20261211", 70.3)]
    return i, m, s, t


def test_full_score_30():
    i, m, s, t = full_inputs()
    r = cs.score_stock(D, i, m, s, {D[-1]: 2_000_000}, FLAT, t, 1.0)  # 當沖比 20%
    assert r["total"] == 30 and not r["capped"] and r["insufficient"] == []


def test_daytrade_cap():
    i, m, s, t = full_inputs()
    r = cs.score_stock(D, i, m, s, {D[-1]: 4_500_000}, FLAT, t, 1.0)  # 4,500 張 / 10,000 張 = 45%
    assert r["raw_total"] == 30 and r["total"] == 5 and r["capped"]
    assert r["trap"]["level"] == "警戒" and any("倒貨" in w for w in r["warnings"])


def test_hot_foreign_cap():
    i, m, s, t = full_inputs()
    i[D[-1]]["foreign"] = 1500  # 外資買超佔成交量 15%
    r = cs.score_stock(D, i, m, s, {D[-1]: 1_000_000}, FLAT, t, 2.5)  # 當沖 10%，但量比 2.5
    assert r["trap"]["suspected_hot_foreign"] and r["total"] == 5


def test_missing_components_give_zero_not_guess():
    r = cs.score_stock(D, insti((100, 50)), {}, {}, {}, FLAT, [], None)
    assert r["total"] == 15
    assert set(r["insufficient"]) == {"融資減肥", "千張大戶", "空方撤退"}
    assert "當沖資料不足" in r["trap"]["notes"]


def test_all_missing_is_none_not_zero():
    r = cs.score_stock(D, {}, {}, {}, {}, FLAT, [], None)
    assert r["total"] is None and len(r["insufficient"]) == 4
