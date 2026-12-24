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
HIST = ROOT / "docs" / "data" / "history.json"     # 近三年每日指標＋籌碼分，給回測分頁與資產曲線用
BARS_DIR = ROOT / "docs" / "data" / "bars"         # 每檔近三年日K，個股 K 線選「1 年／3 年」時才載入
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


# 大盤成交量時間分佈的備援值（2026-12-23 實際資料：10:30 已成交全天 52%，12:30 為 76%，13:25 停止撮合時 93%）
DEFAULT_VOL_CURVE = {0: 0.0, 5: 0.067, 15: 0.139, 30: 0.235, 60: 0.40, 90: 0.525, 120: 0.59,
                     150: 0.65, 180: 0.71, 210: 0.76, 240: 0.85, 265: 0.933, 270: 1.0}
VOL_CURVE_DAYS = 5


def _interp_curve(points: dict) -> list[float]:
    ks = sorted(points)
    out = []
    for m in range(271):
        lo = max(k for k in ks if k <= m)
        hi = min(k for k in ks if k >= m)
        out.append(points[lo] if hi == lo else points[lo] + (points[hi] - points[lo]) * (m - lo) / (hi - lo))
    return out


def volume_curve(dates: list[str]) -> tuple[list[float], str]:
    """最近幾個交易日大盤成交量時間分佈的平均；每天只抓一次存在 cache/volcurve/。抓不到就用備援值。"""
    d = CACHE / "volcurve"
    d.mkdir(parents=True, exist_ok=True)
    curves = []
    for day in dates[-VOL_CURVE_DAYS:]:
        p = d / f"{day}.json"
        c = json.loads(p.read_text("utf-8")) if p.exists() else None
        if c is None:
            try:
                c = tw.market_volume_curve(day)
            except Exception:  # noqa: BLE001
                c = None
            if c:
                p.write_text(json.dumps(c), "utf-8")
        if c and len(c) == 271:
            curves.append(c)
    for old in sorted(d.glob("*.json"))[:-VOL_CURVE_DAYS * 2]:
        old.unlink()
    if not curves:
        return _interp_curve(DEFAULT_VOL_CURVE), "備援值"
    return [sum(c[i] for c in curves) / len(curves) for i in range(271)], f"最近 {len(curves)} 個交易日"


def volume_fraction(curve: list[float], when: dt.datetime) -> float | None:
    """台北時間 when 時，通常已經成交全天量的幾成。"""
    m = (when.hour - 9) * 60 + when.minute
    if m < 1 or m > 270:
        return None
    return max(curve[m], 0.02)


def tw_session(now: dt.datetime) -> bool:
    t = now.time()
    return now.weekday() < 5 and dt.time(9, 0) <= t <= dt.time(13, 35)


BACKFILL_MONTHS = 40   # 第一次補幾個月（三年＋算指標的暖身期）
HIST_KEEP = 750 + 90


def has_backfill(bars: list[dict], today: dt.date) -> bool:
    """快取已經往回補到約 38 個月前了嗎？用日期判斷（40 個月的交易日只有 800 根左右，用根數判斷會永遠覺得不夠）。"""
    if not bars:
        return False
    y, m = today.year, today.month - (BACKFILL_MONTHS - 2)
    while m <= 0:
        y, m = y - 1, m + 12
    return bars[0]["date"] <= f"{y:04d}-{m:02d}-28"


def update_tw(stock: dict, today: dt.date) -> dict:
    cache = load_cache(stock["code"])
    bars = cache["bars"]
    fresh = bars and (today - dt.date.fromisoformat(bars[-1]["date"])).days <= 45
    # 回測要近三年＋算指標的暖身期：第一次補 40 個月，之後每次只補最近 2 個月
    done = cache.get("backfilled") or has_backfill(bars, today)   # 上市不滿三年的股票補一次就好
    full = not (fresh and done)
    months = tw.months_back(today, BACKFILL_MONTHS if full else 2)
    new, market = tw.fetch_history(stock["code"], cache.get("market") or stock.get("market"), months)
    bars = merge(bars, new)[-HIST_KEEP:]
    save_cache(stock["code"], {"market": market, "bars": bars, "backfilled": bool(done or (full and new))})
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
                rec["bars"] = us.fetch_history(s["code"], "5y")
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
    curve = None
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
            closed = [b["date"] for b in load_cache(tw_items[0][0]).get("bars", []) if b["date"] < today.isoformat()]
            curve, curve_src = volume_curve(closed)
            status.append({"source": "盤中預估量（大盤成交量時間分佈）", "ok": True, "detail": curve_src})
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
            # 台股盤中：量比改用「推估全天量」（目前累計量 ÷ 這個時間點通常已成交的比例）
            if rec["volume_partial"] and rec["market"] != "US" and curve and rec.get("data_time"):
                t = dt.datetime.fromisoformat(rec["data_time"]).astimezone(TPE)
                frac = volume_fraction(curve, t)
                vr = rec["ind"].get("volume_ratio")
                if frac and vr is not None:
                    rec["ind"]["volume_frac"] = round(frac, 3)
                    rec["ind"]["volume_ratio_est"] = round(vr / frac, 2)
        else:
            rec["data_date"], rec["ind"] = None, None
        rec["_all_bars"] = bars            # 回測用完整歷史（美股 2 年）；輸出前拿掉
        rec["bars"] = bars[-KEEP_BARS:]    # 網頁 K 線圖只放最近 130 根

    chip_dates = add_chips(results, cfg.get("chip_rules", {}), status)
    history = add_history(results, chip_dates, cfg.get("chip_rules", {}), vc, vb, srd)
    for r in results:
        if r.get("bars"):
            r["_chart_bars"] = [{k: b[k] for k in ("date", "open", "high", "low", "close", "volume") if k in b}
                                for b in _closed_bars(r)[-HIST_DAYS:]]

    ok = [r for r in results if not r["error"]]
    status.insert(0, {"source": "日 K 行情", "ok": len(ok) == len(results),
                      "detail": f"{len(ok)}/{len(results)} 檔成功" +
                                ("；失敗：" + "、".join(r["code"] for r in results if r["error"])
                                 if len(ok) < len(results) else "")})
    return {
        "generated_at": now.isoformat(timespec="minutes"),
        "thresholds": {"volume_confirm": vc, "volume_burst": vb, "sr_days": srd,
                       "params": cfg.get("trader_params", {})},
        "chip_rules": {k: v for k, v in {**chipscore.DEFAULTS, **cfg.get("chip_rules", {})}.items()
                       if not k.startswith("_")},
        "status": status,
        "stocks": results,
        "_history": history,
    }


SCORE_DAYS = 8      # 每次評分用的籌碼天數（融資 5 日＋前一日股價、連買天數）
CHIP_SCORED = 60    # 回測分頁：最近幾個交易日有籌碼分（約 3 個月）
CHIP_DAYS = CHIP_SCORED + SCORE_DAYS   # 要抓的籌碼天數（每天往前看 8 天）
SIM_DAYS = 8        # 操盤手回測／每日快照的天數
HIST_DAYS = 750     # 回測分頁：近三年的交易日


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


def _closed_bars(r: dict) -> list[dict]:
    if r["market"] == "US":
        bars = list(r.get("_all_bars") or r["bars"])
        if r.get("data_kind") == "盤中" and bars:
            bars = bars[:-1]
        return bars
    return load_cache(r["code"])["bars"]


def _r(x, n=2):
    return None if x is None else round(x, n)


def history_row(sub_bars: list[dict], chips) -> list:
    """回測用的精簡一列：只放操盤手規則會用到的欄位。"""
    ml = ind.month_line(sub_bars) or {}
    ma = ind.ma_alignment(sub_bars) or {}
    closes = [b["close"] for b in sub_bars]
    chip = 0
    if chips and chips.get("applicable"):
        chip = [chips.get("total"), 1 if (chips.get("trap") or {}).get("triggered") else 0]
    return [sub_bars[-1]["date"], sub_bars[-1]["close"],
            _r(ma.get("ma5")), _r(ma.get("ma10")), _r(ma.get("ma20")), ma.get("state"), 1 if ma.get("just_turned_bull") else 0,
            1 if ml.get("above") else 0, _r(ml.get("dist_pct")),
            _r(ind.volume_ratio(sub_bars)), _r(ind.rsi_wilder(closes), 1), _r(ind.atr_wilder(sub_bars), 3),
            _r(ind.change_over(sub_bars, 5)), chip,
            None if sub_bars[-1].get("open") is None else (1 if sub_bars[-1]["close"] > sub_bars[-1]["open"] else 0),
            sub_bars[-1].get("open")]


HIST_COLS = ["date", "close", "ma5", "ma10", "ma20", "ma_state", "turned_bull", "above_month", "month_dist",
             "volume_ratio", "rsi14", "atr14", "chg5_pct", "chip", "red", "open"]


def add_history(results: list[dict], chip_dates: list[str] | None, rules: dict,
                vc: float, vb: float, srd: int) -> dict:
    """每檔近一年每日的指標與籌碼分（只用當天以前的資料）。
    最近 SIM_DAYS 天另外存完整快照給操盤手逐日重播；盤中暫定 K 棒不算。
    籌碼只回溯 CHIP_SCORED 個交易日，更早的日子 chip=0（回測時略過籌碼條件）。"""
    scored = set(chip_dates[SCORE_DAYS - 1:]) if chip_dates else set()
    hist = {}
    for r in results:
        bars = _closed_bars(r)
        rows, snaps = [], []
        start = max(0, len(bars) - HIST_DAYS)
        for i in range(start, len(bars)):
            d = bars[i]["date"]
            sub_bars = bars[: i + 1]
            if r["type"] == "台股個股":
                recent = i >= len(bars) - SIM_DAYS
                chips = chip_score_at(r, chip_dates, d, rules) if chip_dates and (d in scored or recent) else None
            else:
                chips = r.get("chips")
            if i >= len(bars) - SIM_DAYS:
                full = chips if chips is not None else {"applicable": True, "total": None, "note": "沒有籌碼資料"}
                snaps.append({"date": d, "ind": ind.compute_all(sub_bars, vc, vb, srd), "chips": full})
            rows.append(history_row(sub_bars, chips))
        r["snapshots"] = snaps
        hist[r["code"]] = {"name": r["name"], "market": r["market"], "type": r["type"],
                           "style": r.get("style"), "rows": rows}
    return {"cols": HIST_COLS, "chip_from": min(scored) if scored else None, "stocks": hist}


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
    history = data.pop("_history", None)
    BARS_DIR.mkdir(parents=True, exist_ok=True)
    for s in data["stocks"]:
        s.pop("_all_bars", None)
        cb = s.pop("_chart_bars", None)
        if cb:
            (BARS_DIR / f"{s['code']}.json").write_text(
                json.dumps({"code": s["code"], "bars": cb}, ensure_ascii=False, separators=(",", ":")), "utf-8")
    if history:
        history["generated_at"] = data["generated_at"]
        HIST.write_text(json.dumps(history, ensure_ascii=False, separators=(",", ":")), "utf-8")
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
