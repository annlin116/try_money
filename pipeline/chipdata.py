"""台股籌碼資料：三大法人、融資、借券賣出、當沖（證交所／櫃買中心，每日全市場），
以及集保千張大戶（週資料）。

每個來源每天抓一次全市場表，存成 cache/chips/<市場>/<來源>/<日期>.json，
之後名單評分與全市場篩選共用。已有的日期不重抓；當天還沒公布的下次排程再試。
單位：法人買賣超換算成「張」；融資餘額本來就是「張」；借券與當沖保留「股」。
"""
from __future__ import annotations

import datetime as dt
import json
import re
from pathlib import Path

from .net import FetchError, get_json
from .tw import num

ROOT = Path(__file__).resolve().parent.parent
CHIPS = ROOT / "cache" / "chips"
KEEP_DAYS = 75   # 回測分頁要近 3 個月（60 個交易日評分＋往前 8 天），多留一點緩衝

TWSE = {
    "insti": ("https://www.twse.com.tw/rwd/zh/fund/T86", {"selectType": "ALLBUT0999"}),
    "margin": ("https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN", {"selectType": "ALL"}),
    "sbl": ("https://www.twse.com.tw/rwd/zh/marginTrading/TWT93U", {}),
    "daytrade": ("https://www.twse.com.tw/rwd/zh/dayTrading/TWTB4U", {"selectType": "All"}),
}
TPEX = {
    "insti": ("https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade", {"type": "Daily", "sect": "EW"}),
    "margin": ("https://www.tpex.org.tw/www/zh-tw/margin/balance", {}),
    "sbl": ("https://www.tpex.org.tw/www/zh-tw/margin/sbl", {}),
}
SOURCES = ["insti", "margin", "sbl", "daytrade"]
# 櫃買個股當沖表還沒找到穩定的端點：上櫃股的當沖比會顯示「資料不足」
SOURCES_BY_MARKET = {"TWSE": SOURCES, "TPEx": ["insti", "margin", "sbl"]}


# ---------- 表格解析 ----------
def tables_of(j: dict) -> list[tuple[list[str], list[list]]]:
    out = []
    for t in j.get("tables") or []:
        if t.get("fields") and t.get("data"):
            out.append((t["fields"], t["data"]))
    for fk, dk in (("fields", "data"), ("creditFields", "creditList")):
        if j.get(fk) and j.get(dk):
            out.append((j[fk], j[dk]))
    for k, v in j.items():  # 舊格式 fields9/data9 之類
        m = re.fullmatch(r"fields(\d+)", k)
        if m and j.get(f"data{m.group(1)}"):
            out.append((v, j[f"data{m.group(1)}"]))
    return out


def _n(f: str) -> str:
    return re.sub(r"\s+", "", str(f))


def find_col(fields, must: list[str], avoid: list[str] = (), nth: int = 0):
    hits = [i for i, f in enumerate(map(_n, fields))
            if all(m in f for m in must) and not any(a in f for a in avoid)]
    return hits[nth] if len(hits) > nth else None


def pick_table(j, must_cols: list[list[str]]):
    for fields, rows in tables_of(j):
        if find_col(fields, ["代號"]) is not None and all(find_col(fields, m) is not None for m in must_cols):
            return fields, rows
    return None, None


class ParseError(FetchError):
    pass


def first_of(*xs):
    return next((x for x in xs if x is not None), None)


def _rows(fields, rows, code_i, cols: dict, divisors: dict | None = None):
    divisors = divisors or {}
    out = {}
    for r in rows:
        code = str(r[code_i]).strip()
        if not re.fullmatch(r"\d{4,6}[A-Z]?", code):
            continue
        vals = {}
        for k, i in cols.items():
            v = num(r[i]) if i is not None else None
            vals[k] = None if v is None else v / divisors.get(k, 1)
        out[code] = vals
    return out


# 櫃買三大法人表的 7 組欄位順序（每組：買進、賣出、買賣超股數）
TPEX_INSTI_GROUPS = ["外資及陸資(不含外資自營商)", "外資自營商", "外資及陸資合計", "投信",
                     "自營商(自行買賣)", "自營商(避險)", "自營商合計"]


def parse_insti_positional(fields, rows):
    nets = [i for i, f in enumerate(map(_n, fields)) if f == "買賣超股數"]
    if len(nets) != 7 or _n(fields[0]) != "代號":
        return None
    g = dict(zip(TPEX_INSTI_GROUPS, nets))
    d = _rows(fields, rows, 0, {"f1": g["外資及陸資(不含外資自營商)"], "f2": g["外資自營商"],
                                "trust": g["投信"], "dealer": g["自營商合計"]},
              {"f1": 1000.0, "f2": 1000.0, "trust": 1000.0, "dealer": 1000.0})
    return {c: {"foreign": (v["f1"] or 0) + (v["f2"] or 0), "trust": v["trust"] or 0, "dealer": v["dealer"]}
            for c, v in d.items() if v["f1"] is not None}


def parse_insti(j):
    for fields, rows in tables_of(j):
        got = parse_insti_positional(fields, rows)
        if got is not None:
            return got
    fields, rows = pick_table(j, [["投信", "買賣超"]])
    if not fields:
        raise ParseError(f"三大法人表找不到投信買賣超欄：{_all_fields(j)}")
    # 外資 = 外陸資（不含外資自營商）＋外資自營商；新舊、上市上櫃欄名不同，逐一比對
    # 證交所：「外陸資買賣超股數(不含外資自營商)」＋「外資自營商買賣超股數」
    # 櫃買：「外資及陸資(不含外資自營商)-買賣超股數」＋「外資自營商-買賣超股數」
    f_main = first_of(find_col(fields, ["不含外資自營商", "買賣超"]),
                      find_col(fields, ["外陸資", "買賣超"]),
                      find_col(fields, ["外資及陸資", "買賣超"]))
    nf = [_n(f) for f in fields]
    f_dealer = next((i for i, f in enumerate(nf) if f.startswith("外資自營商") and "買賣超" in f), None)
    trust = find_col(fields, ["投信", "買賣超"])
    dealer = find_col(fields, ["自營商", "買賣超"], ["外資", "外陸資", "自行", "避險"])
    if f_main is None:
        raise ParseError(f"三大法人表找不到外資買賣超欄：{fields}")
    code_i = find_col(fields, ["代號"])
    unit = 1000.0 if any("股數" in _n(f) for f in fields) else 1.0  # 股→張
    d = _rows(fields, rows, code_i, {"f1": f_main, "f2": f_dealer, "trust": trust, "dealer": dealer},
              {"f1": unit, "f2": unit, "trust": unit, "dealer": unit})
    return {c: {"foreign": (v["f1"] or 0) + (v["f2"] or 0), "trust": v["trust"] or 0, "dealer": v["dealer"]}
            for c, v in d.items() if v["f1"] is not None}


def parse_margin(j):
    fields, rows = pick_table(j, [["餘額"]])
    if not fields:
        raise ParseError(f"融資表找不到餘額欄：{_all_fields(j)}")
    # 證交所：融資與融券各有一組「前日餘額／今日餘額」，融資在前
    today = find_col(fields, ["今日餘額"])
    prev = find_col(fields, ["前日餘額"])
    if today is None:  # 櫃買：「資餘額」「前資餘額」之類
        today = find_col(fields, ["資", "餘額"], ["前", "券"])
        prev = find_col(fields, ["前", "資", "餘額"], ["券"])
    if today is None or prev is None:
        raise ParseError(f"融資表欄位對不上：{fields}")
    d = _rows(fields, rows, find_col(fields, ["代號"]), {"prev": prev, "today": today})
    return {c: v for c, v in d.items() if v["today"] is not None and v["prev"] is not None}


def parse_sbl(j):
    fields, rows = pick_table(j, [["餘額"]])
    if not fields:
        raise ParseError(f"借券表找不到餘額欄：{_all_fields(j)}")
    # 證交所 TWT93U：融券用「今日餘額」，借券賣出用「當日餘額」
    col = first_of(find_col(fields, ["當日餘額"]), find_col(fields, ["借券", "餘額"], ["前"]))
    if col is None:
        raise ParseError(f"借券表找不到借券賣出餘額欄：{fields}")
    d = _rows(fields, rows, find_col(fields, ["代號"]), {"bal": col})
    return {c: v["bal"] for c, v in d.items() if v["bal"] is not None}


def parse_daytrade(j):
    fields, rows = pick_table(j, [["沖"]])
    if not fields:
        raise ParseError(f"當沖表找不到當沖欄：{_all_fields(j)}")
    col = first_of(find_col(fields, ["當日沖銷", "成交股數"]), find_col(fields, ["當沖", "成交股數"]),
                   find_col(fields, ["沖", "股數"]))
    if col is None:
        raise ParseError(f"當沖表找不到成交股數欄：{fields}")
    d = _rows(fields, rows, find_col(fields, ["代號"]), {"sh": col})
    return {c: v["sh"] for c, v in d.items() if v["sh"] is not None}


PARSERS = {"insti": parse_insti, "margin": parse_margin, "sbl": parse_sbl, "daytrade": parse_daytrade}


def _all_fields(j):
    return [f for f, _ in tables_of(j)] or list(j.keys())[:10]


# ---------- 抓取 ----------
def fetch_day(market: str, source: str, date: str) -> dict | None:
    """date：YYYY-MM-DD。回傳 {code: …}；當天沒資料（假日或尚未公布）回傳 None。"""
    url, extra = (TWSE if market == "TWSE" else TPEX)[source]
    y, m, d = date.split("-")
    if market == "TWSE":
        params = {"date": f"{y}{m}{d}", "response": "json", **extra}
    else:
        params = {"date": f"{y}/{m}/{d}", "response": "json", **extra}
    j = get_json(url, params)
    stat = str(j.get("stat", "OK")).upper()
    if stat not in ("OK",) or not tables_of(j):
        return None
    data = PARSERS[source](j)
    return data or None


def cache_path(market, source, date) -> Path:
    return CHIPS / market / source / f"{date}.json"


_DAY_CACHE: dict = {}


def load_day(market, source, date):
    """讀某天某來源的快取。回測會重複讀同一天很多次，所以記在記憶體裡（update() 寫檔時會清掉）。"""
    p = cache_path(market, source, date)
    key = str(p)
    if key not in _DAY_CACHE:
        _DAY_CACHE[key] = json.loads(p.read_text("utf-8")) if p.exists() else None
    return _DAY_CACHE[key]


def update(markets: list[str], dates: list[str], log: list) -> None:
    """補齊每個市場、每個來源在 dates 裡缺的日期。失敗記到 log，不中斷。"""
    _DAY_CACHE.clear()
    for market in markets:
        for source in SOURCES_BY_MARKET.get(market, SOURCES):
            got, missing, errors = 0, [], []
            for date in dates:
                if len(errors) >= 2:
                    break
                p = cache_path(market, source, date)
                if p.exists():
                    continue
                try:
                    data = fetch_day(market, source, date)
                except Exception as e:  # noqa: BLE001
                    errors.append(f"{date}: {str(e)[:120]}")
                    continue
                if data is None:
                    missing.append(date)
                    continue
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
                _DAY_CACHE.pop(str(p), None)
                got += 1
            _prune(CHIPS / market / source)
            ok = not errors
            detail = f"新增 {got} 天"
            if missing:
                detail += f"；尚未公布或無資料：{', '.join(missing)}"
            if errors:
                detail += f"；錯誤：{errors[0]}（本次先停，下次排程再試）"
            log.append({"source": f"{'上市' if market == 'TWSE' else '上櫃'}{NAMES[source]}", "ok": ok, "detail": detail})


NAMES = {"insti": "三大法人", "margin": "融資", "sbl": "借券賣出", "daytrade": "當沖"}


def _prune(folder: Path):
    if not folder.exists():
        return
    files = sorted(folder.glob("*.json"))
    for f in files[:-KEEP_DAYS]:
        f.unlink()


def series(market, source, dates, code):
    out = {}
    for d in dates:
        day = load_day(market, source, d)
        if day is not None and code in day:
            out[d] = day[code]
    return out


def latest_date_with(market, source, dates):
    for d in reversed(dates):
        if cache_path(market, source, d).exists():
            return d
    return None


# ---------- 集保千張大戶 ----------
TDCC_OD = "https://smart.tdcc.com.tw/opendata/getOD.ashx?id=1-5"
TDCC_QRY = "https://www.tdcc.com.tw/portal/zh/smWeb/qryStock"
TDCC_DIR = ROOT / "cache" / "tdcc"
BIG_LEVEL = "15"  # 持股分級 15 = 1,000,001 股以上（千張以上）


def tdcc_update_latest(log: list) -> None:
    """下載集保開放資料（只有最新一週、全部證券），存 cache/tdcc/<YYYYMMDD>.json：{code: 千張大戶%}。"""
    import csv
    import io

    import requests

    from .net import UA
    try:
        r = requests.get(TDCC_OD, headers={"User-Agent": UA}, timeout=60)
        r.raise_for_status()
        text = r.content.decode("utf-8-sig", errors="replace")
        rd = csv.reader(io.StringIO(text))
        header = next(rd)
        hi = {_n(h): i for i, h in enumerate(header)}
        i_date = next(i for k, i in hi.items() if "日期" in k)
        i_code = next(i for k, i in hi.items() if "代號" in k)
        i_lvl = next(i for k, i in hi.items() if "分級" in k)
        i_pct = next(i for k, i in hi.items() if "比例" in k)
        week, data = None, {}
        for row in rd:
            if len(row) <= max(i_date, i_code, i_lvl, i_pct):
                continue
            if row[i_lvl].strip() == BIG_LEVEL:
                week = row[i_date].strip()
                v = num(row[i_pct])
                if v is not None:
                    data[row[i_code].strip()] = v
        if not week or not data:
            raise FetchError(f"集保 CSV 沒有分級 15 的資料；表頭：{header}")
        TDCC_DIR.mkdir(parents=True, exist_ok=True)
        p = TDCC_DIR / f"{week}.json"
        old = json.loads(p.read_text("utf-8")) if p.exists() else {}
        old.update(data)
        p.write_text(json.dumps(old, separators=(",", ":")), "utf-8")
        log.append({"source": "集保千張大戶（最新週）", "ok": True, "detail": f"{week}，{len(data)} 檔"})
    except Exception as e:  # noqa: BLE001
        log.append({"source": "集保千張大戶（最新週）", "ok": False, "detail": str(e)[:200]})


def _strip(html: str) -> str:
    return re.sub(r"<[^>]+>", " ", html).replace("&nbsp;", " ")


def tdcc_backfill(codes: list[str], weeks: int, log: list) -> None:
    """名單內個股缺的週資料，用集保官網的個股查詢（近一年）補到最近 weeks 週。"""
    import time

    import requests

    from .net import UA
    s = requests.Session()
    s.headers["User-Agent"] = UA
    done, errs = 0, []
    try:
        page = s.get(TDCC_QRY, timeout=30).text
        token = re.search(r'name="SYNCHRONIZER_TOKEN"\s+value="([^"]+)"', page)
        sel = re.search(r'<select[^>]*id="scaDate"[^>]*>(.*?)</select>', page, re.S)
        if not token or not sel:
            raise FetchError("集保查詢頁格式不符（找不到 token 或日期選單）")
        all_weeks = re.findall(r'<option[^>]*value="(\d{8})"', sel.group(1))[:weeks]
        if not all_weeks:
            raise FetchError("集保查詢頁沒有可選日期")
        for week in all_weeks:
            p = TDCC_DIR / f"{week}.json"
            cur = json.loads(p.read_text("utf-8")) if p.exists() else {}
            need = [c for c in codes if c not in cur]
            for code in need:
                time.sleep(1.5)
                try:
                    html = s.post(TDCC_QRY, timeout=30, data={
                        "SYNCHRONIZER_TOKEN": token.group(1), "SYNCHRONIZER_URI": "/portal/zh/smWeb/qryStock",
                        "method": "submit", "firDate": all_weeks[0], "scaDate": week,
                        "sqlMethod": "StockNo", "stockNo": code, "stockName": ""}).text
                    nt = re.search(r'name="SYNCHRONIZER_TOKEN"\s+value="([^"]+)"', html)
                    if nt:
                        token = nt
                    text = _strip(html)
                    m = re.search(r"(?:^|\s)15\s+1,000,001以上\s+[\d,]+\s+[\d,]+\s+([\d.]+)", text)
                    if m:
                        cur[code] = float(m.group(1))
                        done += 1
                    elif "查無" in text:
                        cur[code] = None  # 該週查無（例如尚未上市），記下來避免重查
                    else:
                        errs.append(f"{code}@{week} 解析失敗")
                except Exception as e:  # noqa: BLE001
                    errs.append(f"{code}@{week} {type(e).__name__}")
            if need:
                TDCC_DIR.mkdir(parents=True, exist_ok=True)
                p.write_text(json.dumps(cur, separators=(",", ":")), "utf-8")
        log.append({"source": "集保千張大戶", "ok": not errs,
                    "detail": (f"補了 {done} 筆" if done else "已是最新") + (f"；失敗 {len(errs)} 筆，例：{errs[0]}" if errs else "")})
    except Exception as e:  # noqa: BLE001
        log.append({"source": "集保千張大戶", "ok": False, "detail": str(e)[:200]})


def tdcc_weeks(code: str, n: int = 4, upto: str | None = None) -> list[tuple[str, float]]:
    """最近 n 週的千張大戶比例；upto（YYYY-MM-DD）指定時只取那天以前的週，回測用。"""
    if not TDCC_DIR.exists():
        return []
    limit = upto.replace("-", "") if upto else None
    out = []
    for p in sorted(TDCC_DIR.glob("*.json")):
        if limit and p.stem > limit:
            continue
        v = json.loads(p.read_text("utf-8")).get(code)
        if v is not None:
            out.append((p.stem, v))
    return out[-n:]
