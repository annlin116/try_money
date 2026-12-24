"""台股日 K（證交所 / 櫃買中心官方網站）與盤中即時報價（證交所基本市況報導）。

成交量一律換算成「張」。
欄位用名稱比對而非固定位置，官方改欄位順序時不會默默抓錯欄。
"""
from __future__ import annotations

import datetime as dt
import re

from .net import FetchError, get_json

TWSE_DAY = "https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY"
TPEX_DAY_NEW = "https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock"
TPEX_DAY_OLD = "https://www.tpex.org.tw/web/stock/aftertrading/daily_trading_info/st43_result.php"
MIS = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp"
MI_5MINS = "https://www.twse.com.tw/rwd/zh/afterTrading/MI_5MINS"   # 大盤每 5 秒累計委託成交統計


def num(s):
    if s is None:
        return None
    s = str(s).replace(",", "").strip()
    s = re.sub(r"^[Xx+]", "", s)
    if s in ("", "--", "---", "-", "除權息", "除息", "除權"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def roc_to_iso(s: str) -> str | None:
    m = re.match(r"\s*(\d{2,3})/(\d{1,2})/(\d{1,2})", str(s))
    if not m:
        return None
    y, mo, d = int(m.group(1)) + 1911, int(m.group(2)), int(m.group(3))
    return dt.date(y, mo, d).isoformat()


def _norm(f: str) -> str:
    return re.sub(r"\s+", "", f)


def parse_table(fields: list[str], rows: list[list], volume_unit_hint: str = "auto") -> list[dict]:
    """依欄位名稱解析日 K 表。找不到必要欄位就丟例外，不猜。"""
    nf = [_norm(f) for f in fields]

    def idx(*keys):
        for k in keys:
            for i, f in enumerate(nf):
                if k in f:
                    return i
        return None

    i_date = idx("日期")
    i_open, i_high, i_low, i_close = idx("開盤"), idx("最高"), idx("最低"), idx("收盤")
    i_vol = idx("成交股數", "成交張數", "成交仟股")
    if None in (i_date, i_open, i_high, i_low, i_close, i_vol):
        raise FetchError(f"欄位對不上：{fields}")
    vf = nf[i_vol]
    divisor = 1000.0 if vf.endswith("股數") and "仟" not in vf else 1.0

    bars = []
    for r in rows:
        d = roc_to_iso(r[i_date])
        o, h, l, c, v = (num(r[i_open]), num(r[i_high]), num(r[i_low]),
                         num(r[i_close]), num(r[i_vol]))
        if not d or None in (o, h, l, c) or v is None:
            continue  # 無成交日（價格為 --）略過，不補值
        bars.append({"date": d, "open": o, "high": h, "low": l, "close": c,
                     "volume": round(v / divisor, 3)})
    return bars


def twse_month(code: str, year: int, month: int) -> list[dict] | None:
    """回傳該月日 K；查無此股（可能是上櫃）回傳 None。"""
    j = get_json(TWSE_DAY, {"date": f"{year}{month:02d}01", "stockNo": code, "response": "json"})
    if str(j.get("stat", "")).upper() != "OK":
        return None
    return parse_table(j.get("fields", []), j.get("data", []))


def tpex_month(code: str, year: int, month: int) -> list[dict] | None:
    try:
        j = get_json(TPEX_DAY_NEW, {"code": code, "date": f"{year}/{month:02d}/01", "response": "json"})
        tables = j.get("tables") or []
        if tables and tables[0].get("data"):
            t = tables[0]
            return parse_table(t.get("fields", []), t["data"])
    except FetchError:
        pass
    # 舊版端點（欄位：日期、成交仟股、成交仟元、開盤、最高、最低、收盤、漲跌、筆數）
    j = get_json(TPEX_DAY_OLD, {"l": "zh-tw", "d": f"{year - 1911}/{month:02d}", "stkno": code})
    rows = j.get("aaData") or []
    if not rows:
        return None
    return parse_table(["日期", "成交仟股", "成交仟元", "開盤", "最高", "最低", "收盤", "漲跌", "筆數"], rows)


def months_back(today: dt.date, n: int) -> list[tuple[int, int]]:
    out, y, m = [], today.year, today.month
    for _ in range(n):
        out.append((y, m))
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    return list(reversed(out))


def fetch_history(code: str, market_hint: str | None, months: list[tuple[int, int]]) -> tuple[list[dict], str]:
    """回傳 (bars, 實際市場 'TWSE'|'TPEx')。先試提示的市場，查無資料再試另一個。"""
    order = ["TPEx", "TWSE"] if market_hint == "TPEx" else ["TWSE", "TPEx"]
    last_err = None
    for market in order:
        fn = twse_month if market == "TWSE" else tpex_month
        bars, found = [], False
        try:
            for y, m in months:
                got = fn(code, y, m)
                if got is None:
                    # 當月可能還沒有資料（月初假日），只有全部月份都查無才換市場
                    continue
                found = True
                bars.extend(got)
        except FetchError as e:
            last_err = e
            continue
        if found:
            return bars, market
    raise FetchError(f"{code} 在證交所與櫃買中心都查無資料" + (f"（{last_err}）" if last_err else ""))


def intraday_quotes(items: list[tuple[str, str]]) -> dict:
    """items: [(code, 'TWSE'|'TPEx')]。回傳 {code: {...}}；沒有成交價的股票不回傳。
    注意：這是證交所網站的基本市況報導端點，不是正式 OpenAPI，格式可能無預警變動。"""
    if not items:
        return {}
    ex_ch = "|".join(f"{'tse' if m == 'TWSE' else 'otc'}_{c}.tw" for c, m in items)
    j = get_json(MIS, {"ex_ch": ex_ch, "json": "1", "delay": "0"})
    out = {}
    for q in j.get("msgArray", []):
        z = num(q.get("z"))
        if z is None:
            # 這一刻剛好沒有成交時 z 會是「-」：改用最近一筆成交價，再不行用最佳買賣價的中間值
            z = num(q.get("pz"))
        if z is None:
            bid = num((q.get("b") or "").split("_")[0])
            ask = num((q.get("a") or "").split("_")[0])
            z = round((bid + ask) / 2, 2) if bid and ask else (bid or ask)
        if z is None:
            continue
        ts = int(q.get("tlong", 0)) / 1000
        t = dt.datetime.fromtimestamp(ts, dt.timezone(dt.timedelta(hours=8))) if ts else None
        out[q.get("c")] = {
            "price": z, "open": num(q.get("o")), "high": num(q.get("h")), "low": num(q.get("l")),
            "volume": num(q.get("v")),  # 累積成交量（張）
            "prev_close": num(q.get("y")),
            "time": t.isoformat(timespec="minutes") if t else None,
            "date": t.date().isoformat() if t else None,
        }
    return out


def market_volume_curve(date: str) -> list[float] | None:
    """某一天大盤的成交量時間分佈：回傳 271 個數字，第 i 個是 09:00 後第 i 分鐘「累計成交量 ÷ 全天成交量」。
    用來推估盤中的全天量（和 XQ 內建預估量同一個做法：依過去每分鐘的成交量分佈比重，從當下累計量推算）。"""
    j = get_json(MI_5MINS, {"date": date.replace("-", ""), "response": "json"})
    rows = j.get("data") or []
    if j.get("stat") != "OK" or not rows:
        return None
    fi = (j.get("fields") or []).index("累積成交數量") if "累積成交數量" in (j.get("fields") or []) else 6
    pts = []
    for r in rows:
        h, m, sec = (int(x) for x in r[0].split(":"))
        v = num(r[fi])
        if v is not None:
            pts.append(((h - 9) * 60 + m + sec / 60, v))
    total = pts[-1][1] if pts else 0
    if not total:
        return None
    out, k, last = [], 0, 0.0
    for minute in range(271):
        while k < len(pts) and pts[k][0] <= minute:
            last = pts[k][1]
            k += 1
        out.append(round(last / total, 4))
    out[-1] = 1.0
    return out
