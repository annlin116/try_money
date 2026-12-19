"""每次排程執行的入口：抓資料 → 算指標 → 輸出 docs/data/watch.json。

用法：
  python -m pipeline.build              # 正常更新
  python -m pipeline.build --selftest   # 只測試每個資料來源通不通
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import traceback
from pathlib import Path
from zoneinfo import ZoneInfo

from . import indicators as ind
from . import chipdata, chipscore, tw, us
from .net import FetchError

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "config" / "watchlist.json"
CACHE = ROOT / "cache"
OUT = ROOT / "docs" / "data" / "watch.json"
SNAP = ROOT / "docs" / "data" / "snapshots.json"   # 給操盤手模擬用（pipeline/sim.js）
TPE = ZoneInfo("Asia/Taipei")
NY = ZoneInfo("America/New_York")
TYPE_ORDER = ["台股ETF", "台股個股", "美股ETF", "美股個股"]
KEEP_BARS = 130


def ordered(stocks: list[dict]) -> list[dict]:
    """台股ETF → 台股個股 → 美股ETF → 美股個股；同組維持名單內順序（新加的在組別最後）。"""
    return sorted(stocks, key=lambda s: (TYPE_ORDER.index(s["type"]) if s["type"] in TYPE_ORDER else 99,
                                         stocks.index(s)))


def load_cache(code: str) -> dict:
    p = CACHE / f"{code}.json"
    if p.exists():
        return json.loads(p.read_text("utf-8"))
    return {"market": None, "bars": []}


def save_cache(code: str, data: dict) -> None:
    CACHE.mkdir(exist_ok=True)
    (CACHE / f"{code}.json").write_text(json.dumps(data, ensure_ascii=False), "utf-8")


def merge(old: list[dict], new: list[dict]) -> list[dict]:
    m = {b["date"]: b for b in old}
    m.update({b["date"]: b for b in new})
    return [m[k] for k in sorted(m)]


def tw_session(now: dt.datetime) -> bool:
    t = now.time()
    return now.weekday() < 5 and dt.time(9, 0) <= t <= dt.time(13, 35)


def update_tw(stock: dict, today: dt.date) -> dict:
    cache = load_cache(stock["code"])
    bars = cache["bars"]
    fresh = bars and (today - dt.date.fromisoformat(bars[-1]["date"])).days <= 45
    months = tw.months_back(today, 2 if (len(bars) >= 80 and fresh) else 5)
    new, market = tw.fetch_history(stock["code"], cache.get("market") or stock.get("market"), months)
    bars = merge(bars, new)[-260:]
    save_cache(stock["code"], {"market": market, "bars": bars})
    return {"market": market, "bars": bars}


def build(now: dt.datetime) -> dict:
    cfg = json.loads(CONFIG.read_text("utf-8"))
    th = cfg.get("thresholds", {})
    vc, vb = th.get("volume_confirm", 1.2), th.get("volume_burst", 1.5)
    srd = int(th.get("sr_days", 10))
    today = now.date()
    status, results = [], []

    tw_items = []
    for s in ordered(cfg["stocks"]):
        rec = {k: s[k] for k in ("code", "name", "type")}
        if s.get("style"):
            rec["style"] = s["style"]
        rec.update(market=s["market"], error=None, data_kind=None, data_time=None, bars=[])
        try:
            if s["market"] == "US":
                rec["bars"] = us.fetch_history(s["code"])
                rec["source"] = "Yahoo Finance（yfinance，非官方）"
            else:
                got = update_tw(s, today)
                rec["market"], rec["bars"] = got["market"], got["bars"]
                rec["source"] = "證交所" if got["market"] == "TWSE" else "櫃買中心"
                tw_items.append((s["code"], got["market"]))
        except Exception as e:  # noqa: BLE001
            cached = load_cache(s["code"])["bars"] if s["market"] != "US" else []
            rec["bars"] = cached
            rec["error"] = f"{e}" + ("（顯示的是上次成功抓到的資料）" if cached else "")
            rec["source"] = "快取" if cached else None
        results.append(rec)

    # 盤中：用即時報價補今天的暫定 K 棒（不寫進快取）
    intraday_note = None
    if tw_session(now) and tw_items:
        try:
            quotes = tw.intraday_quotes(tw_items)
            for rec in results:
                q = quotes.get(rec["code"])
                if not q or not rec["bars"] or q["date"] != today.isoformat():
                    continue
                if rec["bars"][-1]["date"] >= q["date"]:
                    continue
                rec["bars"].append({"date": q["date"], "open": q["open"] or q["price"],
                                    "high": q["high"] or q["price"], "low": q["low"] or q["price"],
                                    "close": q["price"], "volume": q["volume"] or 0})
                rec["data_kind"], rec["data_time"] = "盤中", q["time"]
                rec["source"] += "＋基本市況報導（盤中）"
            status.append({"source": "證交所盤中報價", "ok": True, "detail": f"{len(quotes)} 檔有成交價"})
        except Exception as e:  # noqa: BLE001
            intraday_note = str(e)
            status.append({"source": "證交所盤中報價", "ok": False, "detail": intraday_note})

    ny_now = now.astimezone(NY)
    us_open = ny_now.weekday() < 5 and dt.time(9, 30) <= ny_now.time() < dt.time(16, 0)
    for rec in results:
        bars = rec["bars"]
        if bars:
            rec["data_date"] = bars[-1]["date"]
            if rec["data_kind"] is None:
                if rec["market"] == "US" and us_open and bars[-1]["date"] == ny_now.date().isoformat():
                    rec["data_kind"], rec["data_time"] = "盤中", ny_now.isoformat(timespec="minutes")
                else:
                    rec["data_kind"] = "收盤"
            rec["volume_unit"] = "股" if rec["market"] == "US" else "張"
            rec["volume_partial"] = rec["data_kind"] == "盤中"
            rec["ind"] = ind.compute_all(bars, vc, vb, srd)
        else:
            rec["data_date"], rec["ind"] = None, None
        rec["bars"] = bars[-KEEP_BARS:]

    chip_dates = add_chips(results, cfg.get("chip_rules", {}), status)
    add_snapshots(results, chip_dates, cfg.get("chip_rules", {}), vc, vb, srd)

    ok = [r for r in results if not r["error"]]
    status.insert(0, {"source": "日 K 行情", "ok": len(ok) == len(results),
                      "detail": f"{len(ok)}/{len(results)} 檔成功" +
                                ("；失敗：" + "、".join(r["code"] for r in results if r["error"])
                                 if len(ok) < len(results) else "")})
    return {
        "generated_at": now.isoformat(timespec="minutes"),
        "thresholds": {"volume_confirm": vc, "volume_burst": vb, "sr_days": srd},
        "chip_rules": {k: v for k, v in {**chipscore.DEFAULTS, **cfg.get("chip_rules", {})}.items()
                       if not k.startswith("_")},
        "status": status,
        "stocks": results,
    }


CHIP_DAYS = 16      # 抓最近幾個交易日的籌碼：回測 8 天 × 每天往前看 8 天
SCORE_DAYS = 8      # 每次評分用的籌碼天數（融資 5 日＋前一日股價、連買天數）
SIM_DAYS = 8        # 操盤手回測／每日快照的天數


def add_chips(results: list[dict], rules: dict, status: list) -> None:
    """台股個股算籌碼分；台股 ETF 與美股標「不適用」。"""
    for rec in results:
        if rec["type"] == "台股ETF":
            rec["chips"] = {"applicable": False, "reason": "ETF 籌碼面不適用"}
        elif rec["market"] == "US":
            rec["chips"] = {"applicable": False, "reason": "美股籌碼面不適用"}
    targets = [r for r in results if r["type"] == "台股個股"]
    if not targets:
        return None
    # 交易日曆：用快取裡已收盤的 K 棒日期（不含盤中暫定 K 棒）
    closed = {}
    for r in results:
        if r["market"] in ("TWSE", "TPEx"):
            for b in load_cache(r["code"])["bars"]:
                closed[b["date"]] = True
    dates = sorted(closed)[-CHIP_DAYS:]
    if not dates:
        for r in targets:
            r["chips"] = {"applicable": True, "total": None, "note": "沒有行情資料，無法算籌碼"}
        return None
    markets = sorted({r["market"] for r in targets})
    chipdata.update(markets, dates, status)
    codes = [r["code"] for r in targets]
    chipdata.tdcc_backfill(codes, 4, status)  # 只查缺的週；新的一週出現時會自動補

    for r in targets:
        r["chips"] = chip_score_at(r, dates, dates[-1], rules)
    return dates


def chip_score_at(r: dict, dates: list[str], upto: str, rules: dict) -> dict:
    """某一天（含）以前看得到的籌碼分。回測時 upto 是過去的日期，只用那天以前的資料。"""
    m = r["market"]
    avail = [d for d in dates if d <= upto]
    cdate = chipdata.latest_date_with(m, "insti", avail)
    if not cdate:
        return {"applicable": True, "total": None, "note": "三大法人資料不足，無法評分"}
    ds = avail[: avail.index(cdate) + 1][-SCORE_DAYS:]
    bars = [b for b in load_cache(r["code"])["bars"] if b["date"] <= cdate]
    try:
        return chipscore.score_stock(
            ds,
            chipdata.series(m, "insti", ds, r["code"]),
            chipdata.series(m, "margin", ds, r["code"]),
            chipdata.series(m, "sbl", ds, r["code"]),
            chipdata.series(m, "daytrade", ds, r["code"]),
            {b["date"]: b for b in bars},
            chipdata.tdcc_weeks(r["code"], 4, upto=cdate),
            ind.volume_ratio(bars),
            rules,
        )
    except Exception as e:  # noqa: BLE001
        return {"applicable": True, "total": None, "note": f"籌碼計算錯誤：{e}"}


def add_snapshots(results: list[dict], chip_dates: list[str] | None, rules: dict,
                  vc: float, vb: float, srd: int) -> None:
    """每檔最近 SIM_DAYS 個「已收盤」交易日的指標與籌碼，給操盤手逐日重播。盤中暫定 K 棒不算。"""
    for r in results:
        if r["market"] == "US":
            bars = list(r["bars"])
            if r.get("data_kind") == "盤中" and bars:
                bars = bars[:-1]
        else:
            bars = load_cache(r["code"])["bars"]
        snaps = []
        for i in range(max(0, len(bars) - SIM_DAYS), len(bars)):
            d = bars[i]["date"]
            sub_bars = bars[: i + 1]
            if r["type"] == "台股個股":
                chips = chip_score_at(r, chip_dates, d, rules) if chip_dates else \
                    {"applicable": True, "total": None, "note": "沒有籌碼資料"}
            else:
                chips = r.get("chips")
            snaps.append({"date": d, "ind": ind.compute_all(sub_bars, vc, vb, srd), "chips": chips})
        r["snapshots"] = snaps


def _recent_weekdays(n: int) -> list[str]:
    d = dt.datetime.now(TPE).date() - dt.timedelta(days=1)
    out = []
    while len(out) < n:
        if d.weekday() < 5:
            out.append(d.isoformat())
        d -= dt.timedelta(days=1)
    return out


def _chip_check(market: str, source: str):
    """找最近一個有資料的交易日，回報筆數；欄位對不上時把實際欄位印出來方便修。"""
    for d in _recent_weekdays(6):
        try:
            data = chipdata.fetch_day(market, source, d)
        except chipdata.ParseError as e:
            raise RuntimeError(f"欄位對不上（{d}）：{e}") from e
        if data:
            sample = next(iter(data.items()))
            return f"{d} 共 {len(data)} 檔，例：{sample[0]} {sample[1]}"
    return 0


def _tdcc_check():
    import requests
    r = requests.get(chipdata.TDCC_QRY, headers={"User-Agent": "Mozilla/5.0"}, timeout=30)
    t = re.search(r'name="SYNCHRONIZER_TOKEN"', r.text)
    sel = re.findall(r'<option[^>]*value="(\d{8})"', r.text)
    return f"查詢頁正常，可選 {len(sel)} 週，最新 {sel[0]}" if t and sel else 0


def selftest() -> int:
    today = dt.datetime.now(TPE).date()
    month = [(today.year, today.month)] if today.day > 7 else tw.months_back(today, 2)
    checks = [
        ("證交所日K（2330 台積電）", lambda: len(tw.twse_month("2330", *month[-1]) or [])
         or len(tw.twse_month("2330", *tw.months_back(today, 2)[0]) or [])),
        ("櫃買中心日K（6488 環球晶）", lambda: len(tw.tpex_month("6488", *month[-1]) or [])
         or len(tw.tpex_month("6488", *tw.months_back(today, 2)[0]) or [])),
        ("證交所盤中報價（2330）", lambda: f"回應正常，{len(tw.intraday_quotes([('2330', 'TWSE')]))} 檔有成交價（非交易時間為 0 屬正常）"),
        ("Yahoo 美股（NVDA）", lambda: len(us.fetch_history("NVDA", "1mo"))),
    ]
    for market, label in (("TWSE", "上市"), ("TPEx", "上櫃")):
        for src in chipdata.SOURCES_BY_MARKET[market]:
            checks.append((f"{label}{chipdata.NAMES[src]}", lambda m=market, s=src: _chip_check(m, s)))

    checks += [("集保個股查詢頁（千張大戶）", _tdcc_check)]
    lines, failed = ["| 資料來源 | 結果 |", "|---|---|"], 0
    for name, fn in checks:
        try:
            r = fn()
            ok = bool(r)
            lines.append(f"| {name} | {'✅' if ok else '❌'} {r if isinstance(r, str) else f'{r} 筆'} |")
            failed += not ok
        except Exception as e:  # noqa: BLE001
            failed += 1
            lines.append(f"| {name} | ❌ {type(e).__name__}: {str(e)[:400]} |")
    report = "## 資料來源自我檢查\n\n" + "\n".join(lines) + "\n"
    print(report)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write(report)
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        return selftest()
    now = dt.datetime.now(TPE)
    try:
        data = build(now)
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        return 1
    OUT.parent.mkdir(parents=True, exist_ok=True)
    snaps = {s["code"]: s.pop("snapshots", []) for s in data["stocks"]}
    OUT.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
    SNAP.write_text(json.dumps({"generated_at": data["generated_at"], "snapshots": snaps},
                               ensure_ascii=False, separators=(",", ":")), "utf-8")
    for s in data["status"]:
        print(("OK  " if s["ok"] else "FAIL"), s["source"], s["detail"])
    for r in data["stocks"]:
        if r["error"]:
            print("  ", r["code"], r["error"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
