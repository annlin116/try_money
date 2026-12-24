"""美股日 K。用 yfinance（非官方，Yahoo 會動態限流）。
只抓名單上的幾檔、一次一檔、失敗不重打太多次。

Yahoo 長區間（5y）的最後一天有時會晚更新，或剛收盤時成交量還是空的，
所以另外抓一次近 5 天蓋上去；最後一天只缺成交量時，用即時報價的成交量補。"""
from __future__ import annotations

from .net import FetchError


def _nan(v) -> bool:
    return v is None or v != v


def _rows(df) -> dict[str, dict]:
    out = {}
    if df is None or df.empty:
        return out
    for ts, row in df.iterrows():
        o, h, l, c, v = (row.get(k) for k in ("Open", "High", "Low", "Close", "Volume"))
        if any(_nan(x) for x in (o, h, l, c)):
            continue
        d = ts.date().isoformat()
        out[d] = {"date": d, "open": round(float(o), 4), "high": round(float(h), 4),
                  "low": round(float(l), 4), "close": round(float(c), 4),
                  "volume": None if _nan(v) else int(v)}
    return out


def fetch_history(symbol: str, period: str = "8mo") -> list[dict]:
    import yfinance as yf  # 延後載入，台股部分不受影響

    t = yf.Ticker(symbol)
    try:
        df = t.history(period=period, interval="1d", auto_adjust=False)
    except Exception as e:  # noqa: BLE001
        raise FetchError(f"yfinance {symbol}: {e}") from e
    rows = _rows(df)
    if not rows:
        raise FetchError(f"yfinance {symbol}: 回傳空資料（可能被限流）")
    if period not in ("1d", "5d"):
        try:   # 近 5 天另抓一次：最後一天常比長區間早出現
            for d, r in _rows(t.history(period="5d", interval="1d", auto_adjust=False)).items():
                if r["volume"] is not None or d not in rows:
                    rows[d] = r
        except Exception:  # noqa: BLE001
            pass
    bars = [rows[d] for d in sorted(rows)]
    if bars[-1]["volume"] is None:
        try:
            lv = t.fast_info.get("lastVolume")
        except Exception:  # noqa: BLE001
            lv = None
        bars[-1]["volume"] = int(lv) if not _nan(lv) else None
    bars = [b for b in bars[:-1] if b["volume"] is not None] + [bars[-1]]
    if bars[-1]["volume"] is None:
        bars.pop()     # 連即時成交量都沒有：這天先不算，下次再補
    return bars
