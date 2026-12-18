"""美股日 K。用 yfinance（非官方，Yahoo 會動態限流）。
只抓名單上的幾檔、一次一檔、失敗不重打太多次。"""
from __future__ import annotations

from .net import FetchError


def fetch_history(symbol: str, period: str = "8mo") -> list[dict]:
    import yfinance as yf  # 延後載入，台股部分不受影響

    try:
        df = yf.Ticker(symbol).history(period=period, interval="1d", auto_adjust=False)
    except Exception as e:  # noqa: BLE001
        raise FetchError(f"yfinance {symbol}: {e}") from e
    if df is None or df.empty:
        raise FetchError(f"yfinance {symbol}: 回傳空資料（可能被限流）")
    bars = []
    for ts, row in df.iterrows():
        vals = [row.get(k) for k in ("Open", "High", "Low", "Close", "Volume")]
        if any(v is None or v != v for v in vals):  # NaN
            continue
        o, h, l, c, v = (float(x) for x in vals)
        bars.append({"date": ts.date().isoformat(), "open": round(o, 4), "high": round(h, 4),
                     "low": round(l, 4), "close": round(c, 4), "volume": int(v)})
    return bars
