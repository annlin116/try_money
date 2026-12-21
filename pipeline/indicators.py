"""技術指標計算。

所有函式輸入 bars：依日期由舊到新排序的 list[dict]，每筆含
date (YYYY-MM-DD)、open、high、low、close、volume。
資料不足時回傳 None，前端顯示「資料不足」，絕不補值。
"""
from __future__ import annotations

from typing import Optional


def _closes(bars):
    return [b["close"] for b in bars]


def sma(values: list[float], n: int) -> Optional[float]:
    if len(values) < n:
        return None
    return sum(values[-n:]) / n


def sma_series(values: list[float], n: int) -> list[Optional[float]]:
    out: list[Optional[float]] = []
    s = 0.0
    for i, v in enumerate(values):
        s += v
        if i >= n:
            s -= values[i - n]
        out.append(s / n if i >= n - 1 else None)
    return out


def rsi_wilder(closes: list[float], n: int = 14) -> Optional[float]:
    """RSI，Wilder 平滑。需要至少 n+1 筆收盤。"""
    if len(closes) < n + 1:
        return None
    gains, losses = [], []
    for i in range(1, len(closes)):
        d = closes[i] - closes[i - 1]
        gains.append(max(d, 0.0))
        losses.append(max(-d, 0.0))
    avg_g = sum(gains[:n]) / n
    avg_l = sum(losses[:n]) / n
    for g, l in zip(gains[n:], losses[n:]):
        avg_g = (avg_g * (n - 1) + g) / n
        avg_l = (avg_l * (n - 1) + l) / n
    if avg_l == 0:
        return 100.0 if avg_g > 0 else 50.0
    rs = avg_g / avg_l
    return 100 - 100 / (1 + rs)


def true_ranges(bars) -> list[float]:
    trs = []
    for i in range(1, len(bars)):
        h, l, pc = bars[i]["high"], bars[i]["low"], bars[i - 1]["close"]
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    return trs


def atr_wilder(bars, n: int = 14) -> Optional[float]:
    """ATR(n)，Wilder 平滑：首值 = 前 n 個 TR 平均，之後 (前值*(n-1)+TR)/n。
    TR 需要前一日收盤，所以至少要 n+1 根 K 棒。"""
    trs = true_ranges(bars)
    if len(trs) < n:
        return None
    atr = sum(trs[:n]) / n
    for tr in trs[n:]:
        atr = (atr * (n - 1) + tr) / n
    return atr


def atr_pct_rank(bars, n: int = 14, lookback: int = 60) -> Optional[float]:
    """今日 ATR% 在近 lookback 日 ATR% 序列中的百分位（0=最低、100=最高）。
    用來判斷「波動相對自己是高還是低」，不同股票的 ATR% 不能直接比。"""
    trs = true_ranges(bars)
    if len(trs) < n + lookback - 1:
        return None
    atr = sum(trs[:n]) / n
    series = [atr / bars[n]["close"] * 100]
    for i, tr in enumerate(trs[n:], start=n + 1):
        atr = (atr * (n - 1) + tr) / n
        series.append(atr / bars[i]["close"] * 100)
    window = series[-lookback:]
    today = window[-1]
    below = sum(1 for x in window if x < today)
    return below / (len(window) - 1) * 100


def pct(a: Optional[float], b: Optional[float]) -> Optional[float]:
    if a is None or b is None or b == 0:
        return None
    return (a / b - 1) * 100


def ma_alignment(bars) -> Optional[dict]:
    closes = _closes(bars)
    if len(closes) < 21:
        return None
    m5, m10, m20 = sma_series(closes, 5), sma_series(closes, 10), sma_series(closes, 20)

    def state(i):
        a, b, c = m5[i], m10[i], m20[i]
        if None in (a, b, c):
            return None
        if a > b > c:
            return "多頭排列"
        if a < b < c:
            return "空頭排列"
        return "糾結"

    today, yday = state(-1), state(-2)
    return {
        "ma5": m5[-1], "ma10": m10[-1], "ma20": m20[-1],
        "state": today,
        "just_turned_bull": today == "多頭排列" and yday != "多頭排列",
    }


def month_line(bars) -> Optional[dict]:
    """月線 = 20 日均線。剛站回/剛跌破：今天與昨天相對各自月線的位置改變。"""
    closes = _closes(bars)
    if len(closes) < 21:
        return None
    m20 = sma_series(closes, 20)
    above = closes[-1] > m20[-1]
    above_y = closes[-2] > m20[-2]
    return {
        "ma20": m20[-1],
        "above": above,
        "dist_pct": pct(closes[-1], m20[-1]),
        "just_reclaimed": above and not above_y,
        "just_broke": (not above) and above_y,
    }


def volume_ratio(bars, n: int = 20) -> Optional[float]:
    """量比 = 今日量 ÷ 前 n 個交易日（不含今日）的平均量。"""
    if len(bars) < n + 1:
        return None
    prev = [b["volume"] for b in bars[-n - 1:-1]]
    avg = sum(prev) / n
    if avg == 0:
        return None
    return bars[-1]["volume"] / avg


def change_over(bars, days: int) -> Optional[float]:
    if len(bars) < days + 1:
        return None
    return pct(bars[-1]["close"], bars[-1 - days]["close"])


def support_resistance(bars, n: int = 10) -> Optional[dict]:
    """近 n 個交易日（含今日）的最低低點與最高高點。資料不足 n 筆就不算。"""
    if n < 2 or len(bars) < n:
        return None
    window = bars[-n:]
    return {
        "support": min(b["low"] for b in window),
        "resistance": max(b["high"] for b in window),
        "days": len(window),
    }


def rsi_label(r: Optional[float]) -> Optional[str]:
    if r is None:
        return None
    if r > 75:
        return "過熱"
    if r >= 70:
        return "偏熱，宜等回測"
    if r >= 50:
        return "健康"
    if r >= 30:
        return "偏弱"
    return "超賣"


def compute_all(bars, vol_confirm: float = 1.2, vol_burst: float = 1.5, sr_days: int = 10) -> dict:
    closes = _closes(bars)
    last = bars[-1] if bars else None
    atr = atr_wilder(bars)
    vr = volume_ratio(bars)
    r = rsi_wilder(closes)
    high20 = max(closes[-20:]) if len(closes) >= 20 else None
    return {
        "bars_count": len(bars),
        "close": last["close"] if last else None,
        "open": last.get("open") if last else None,
        "red": (last["close"] > last["open"]) if (last and last.get("open") is not None) else None,
        "change_pct": pct(closes[-1], closes[-2]) if len(closes) >= 2 else None,
        "month_line": month_line(bars),
        "ma": ma_alignment(bars),
        "volume_ratio": vr,
        "volume_flag": (None if vr is None else
                        "爆大量" if vr >= vol_burst else
                        "量能確認" if vr >= vol_confirm else "量能普通"),
        "rsi14": r,
        "rsi_label": rsi_label(r),
        "chg5_pct": change_over(bars, 5),
        "chg20_pct": change_over(bars, 20),
        "sr": support_resistance(bars, sr_days),
        "atr14": atr,
        "atr_pct": (atr / last["close"] * 100) if (atr is not None and last and last["close"]) else None,
        "atr_pct_rank60": atr_pct_rank(bars),
        "high_close_20": high20,
    }
