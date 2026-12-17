"""指標單元測試。數字都是手算的，見各測試註解。"""
import math

from pipeline import indicators as ind


def bar(h, l, c, v=100, o=None, d="2026-01-01"):
    return {"date": d, "open": o if o is not None else c, "high": h, "low": l, "close": c, "volume": v}


HAND = [
    bar(10, 9, 9.5),
    bar(11, 9.5, 10.5),   # TR = max(1.5, 1.5, 0)   = 1.5
    bar(10.8, 10, 10.2),  # TR = max(0.8, 0.3, 0.5) = 0.8
    bar(12, 10.1, 11.8),  # TR = max(1.9, 1.8, 0.1) = 1.9
    bar(11.9, 11, 11.2),  # TR = max(0.9, 0.1, 0.8) = 0.9
    bar(13, 12.5, 12.8),  # 跳空：TR = max(0.5, 1.8, 1.3) = 1.8
]


def test_true_ranges_hand():
    assert [round(x, 6) for x in ind.true_ranges(HAND)] == [1.5, 0.8, 1.9, 0.9, 1.8]


def test_atr_wilder_hand():
    # n=3：首值 (1.5+0.8+1.9)/3 = 1.4
    assert math.isclose(ind.atr_wilder(HAND[:4], 3), 1.4)
    # 下一筆 (1.4*2+0.9)/3 = 1.233333
    assert math.isclose(ind.atr_wilder(HAND[:5], 3), 3.7 / 3)
    # 跳空日 (1.233333*2+1.8)/3 = 1.422222
    assert math.isclose(ind.atr_wilder(HAND, 3), (3.7 / 3 * 2 + 1.8) / 3)


def test_atr_insufficient():
    assert ind.atr_wilder(HAND[:3], 3) is None


def test_rsi_hand():
    # n=2，收盤 1,2,1.5,2.5：漲跌 +1,-0.5,+1
    # 首均漲 0.5、均跌 0.25；下一筆均漲 0.75、均跌 0.125 → RS=6 → RSI=85.714
    assert math.isclose(ind.rsi_wilder([1, 2, 1.5, 2.5], 2), 100 - 100 / 7)


def test_rsi_all_up_and_short():
    assert ind.rsi_wilder(list(range(1, 20)), 14) == 100.0
    assert ind.rsi_wilder([1, 2, 3], 14) is None


def test_volume_ratio_excludes_today():
    bars = [bar(1, 1, 1, v=100) for _ in range(20)] + [bar(1, 1, 1, v=150)]
    assert math.isclose(ind.volume_ratio(bars), 1.5)
    assert ind.compute_all(bars)["volume_flag"] == "爆大量"


def test_month_line_just_reclaimed():
    closes = [10.0] * 20 + [9.0, 11.0]
    bars = [bar(c, c, c) for c in closes]
    ml = ind.month_line(bars)
    # 最後 20 筆：18 個 10、9、11 → 均線 9.95；11 > 9.95
    assert math.isclose(ml["ma20"], (18 * 10 + 9 + 11) / 20)
    assert ml["above"] and ml["just_reclaimed"] and not ml["just_broke"]


def test_ma_alignment_bull():
    bars = [bar(c, c, c) for c in range(1, 31)]
    ma = ind.ma_alignment(bars)
    assert ma["state"] == "多頭排列"
    assert math.isclose(ma["ma5"], 28) and math.isclose(ma["ma20"], 20.5)


def test_support_resistance_window():
    bars = [bar(100 + i, 50 + i, 75 + i) for i in range(70)]
    sr = ind.support_resistance(bars, 60)
    assert sr == {"support": 60, "resistance": 169, "days": 60}
    # 預設兩週＝10 個交易日：最後 10 根是 i=60..69
    assert ind.support_resistance(bars) == {"support": 110, "resistance": 169, "days": 10}
    assert ind.support_resistance(bars[:9]) is None


def test_atr_pct_rank_last_is_highest():
    # 前面波動固定，最後一天振幅放大 → 今日 ATR% 應為近 60 日最高（100）
    bars = [bar(10.1, 9.9, 10) for _ in range(80)] + [bar(11, 9, 10)]
    assert ind.atr_pct_rank(bars) == 100.0
    assert ind.atr_pct_rank(bars[:30]) is None


def test_change_over():
    bars = [bar(c, c, c) for c in [10, 11, 12, 13, 14, 15]]
    assert math.isclose(ind.change_over(bars, 5), 50.0)
    assert ind.change_over(bars, 20) is None
