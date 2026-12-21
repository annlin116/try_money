"""解析與流程測試（離線，用格式範例與模擬回應；不產生任何會上線的資料）。"""
import datetime as dt
import math

import pytest

from pipeline import build, chipdata, tw
from pipeline.net import FetchError


@pytest.fixture(autouse=True)
def no_network_chips(tmp_path, monkeypatch):
    """流程測試不碰網路：籌碼抓取改成什麼都不做，快取放暫存資料夾。"""
    monkeypatch.setattr(chipdata, "CHIPS", tmp_path / "chips")
    monkeypatch.setattr(chipdata, "TDCC_DIR", tmp_path / "tdcc")
    monkeypatch.setattr(chipdata, "update", lambda markets, dates, log: None)
    monkeypatch.setattr(chipdata, "tdcc_update_latest", lambda log: None)
    monkeypatch.setattr(chipdata, "tdcc_backfill", lambda codes, weeks, log: None)

TPE = build.TPE

TWSE_SAMPLE = {
    "stat": "OK",
    "fields": ["日期", "成交股數", "成交金額", "開盤價", "最高價", "最低價", "收盤價", "漲跌價差", "成交筆數"],
    "data": [
        ["115/12/01", "25,123,456", "26,000,000,000", "1,030.00", "1,045.00", "1,025.00", "1,040.00", "+10.00", "40,000"],
        ["115/12/02", "0", "0", "--", "--", "--", "--", " 0.00", "0"],
        ["115/12/03", "30,000,000", "1", "1,040.00", "1,050.00", "1,035.00", "1,038.00", "X-2.00", "1"],
    ],
}


def test_parse_twse_sample():
    bars = tw.parse_table(TWSE_SAMPLE["fields"], TWSE_SAMPLE["data"])
    assert len(bars) == 2  # 無成交日略過，不補值
    assert bars[0] == {"date": "2026-12-01", "open": 1030.0, "high": 1045.0, "low": 1025.0,
                       "close": 1040.0, "volume": 25123.456}  # 股 → 張


def test_parse_tpex_old_units_are_lots():
    bars = tw.parse_table(["日期", "成交仟股", "成交仟元", "開盤", "最高", "最低", "收盤", "漲跌", "筆數"],
                          [["115/12/01", "1,234", "100", "50.1", "51", "49.8", "50.5", "+0.4", "900"]])
    assert bars[0]["volume"] == 1234 and bars[0]["date"] == "2026-12-01"


def test_parse_missing_field_raises():
    with pytest.raises(FetchError):
        tw.parse_table(["日期", "收盤價"], [["115/12/01", "10"]])


def test_ordering_groups_and_appends():
    stocks = [{"code": "NVDA", "type": "美股個股"}, {"code": "2330", "type": "台股個股"},
              {"code": "VT", "type": "美股ETF"}, {"code": "006208", "type": "台股ETF"},
              {"code": "2317", "type": "台股個股"}]  # 新加入的台股個股
    assert [s["code"] for s in build.ordered(stocks)] == ["006208", "2330", "2317", "VT", "NVDA"]


def _fake_bars(n, start=100.0):
    d0 = dt.date(2026, 7, 1)
    out, c = [], start
    for i in range(n):
        c = c * (1.01 if i % 3 else 0.995)
        out.append({"date": (d0 + dt.timedelta(days=i)).isoformat(), "open": c, "high": c * 1.01,
                    "low": c * 0.99, "close": c, "volume": 1000 + i})
    return out


def test_build_flow_with_failures(tmp_path, monkeypatch):
    monkeypatch.setattr(build, "CACHE", tmp_path)

    def fake_hist(code, hint, months):
        if code == "1815":
            raise FetchError("模擬：連線失敗")
        return _fake_bars(90), "TPEx" if code == "8021" else "TWSE"

    monkeypatch.setattr(tw, "fetch_history", fake_hist)
    monkeypatch.setattr(build.us, "fetch_history", lambda s, period="8mo": _fake_bars(90))
    monkeypatch.setattr(tw, "intraday_quotes", lambda items: {})

    now = dt.datetime(2026, 12, 17, 22, 0, tzinfo=TPE)
    data = build.build(now)
    codes = [s["code"] for s in data["stocks"]]
    assert codes[0] == "006208" and codes[-3:] == ["VT", "MU", "NVDA"]
    by = {s["code"]: s for s in data["stocks"]}
    assert by["8021"]["market"] == "TPEx" and by["8021"]["source"] == "櫃買中心"
    assert by["1815"]["error"] and by["1815"]["ind"] is None  # 失敗就顯示資料不足，不編造
    assert by["2330"]["data_kind"] == "收盤" and by["2330"]["ind"]["atr14"] > 0
    assert not data["status"][0]["ok"] and "1815" in data["status"][0]["detail"]


def test_intraday_provisional_bar(tmp_path, monkeypatch):
    monkeypatch.setattr(build, "CACHE", tmp_path)
    bars = _fake_bars(90)
    last = dt.date.fromisoformat(bars[-1]["date"])
    today = last + dt.timedelta(days=1)
    while today.weekday() >= 5:
        today += dt.timedelta(days=1)
    monkeypatch.setattr(tw, "fetch_history", lambda c, h, m: (list(bars), "TWSE"))
    monkeypatch.setattr(build.us, "fetch_history", lambda s, period="8mo": list(bars))
    monkeypatch.setattr(tw, "intraday_quotes", lambda items: {
        "2330": {"price": 999.0, "open": 990.0, "high": 1001.0, "low": 985.0, "volume": 500,
                 "prev_close": 980.0, "time": f"{today}T11:00+08:00", "date": today.isoformat()}})
    now = dt.datetime.combine(today, dt.time(11, 0), tzinfo=TPE)
    data = build.build(now)
    s = {x["code"]: x for x in data["stocks"]}["2330"]
    assert s["data_kind"] == "盤中" and s["volume_partial"] and math.isclose(s["ind"]["close"], 999.0)
    # 快取不能被盤中暫定 K 棒污染
    assert build.load_cache("2330")["bars"][-1]["date"] != today.isoformat()


def test_chips_attached(tmp_path, monkeypatch):
    import json
    monkeypatch.setattr(build, "CACHE", tmp_path / "bars")
    bars = _fake_bars(90)
    monkeypatch.setattr(tw, "fetch_history", lambda c, h, m: (list(bars), "TWSE"))
    monkeypatch.setattr(build.us, "fetch_history", lambda s, period="8mo": list(bars))
    monkeypatch.setattr(tw, "intraday_quotes", lambda items: {})
    last = bars[-1]["date"]
    p = chipdata.cache_path("TWSE", "insti", last)
    p.parent.mkdir(parents=True)
    p.write_text(json.dumps({"2330": {"foreign": 100, "trust": 50, "dealer": 0}}))
    data = build.build(dt.datetime(2026, 12, 17, 22, 0, tzinfo=TPE))
    by = {s["code"]: s for s in data["stocks"]}
    assert by["2330"]["chips"]["total"] == 15 and by["2330"]["chips"]["date"] == last
    assert by["2308"]["chips"]["total"] is None  # 法人表裡沒有這檔、其他也沒資料 → 資料不足，不是 0 分
    assert by["006208"]["chips"] == {"applicable": False, "reason": "ETF 籌碼面不適用"}
    assert by["NVDA"]["chips"]["applicable"] is False
    assert "融資減肥" in by["2330"]["chips"]["insufficient"]


def test_snapshots_use_only_past_data(tmp_path, monkeypatch):
    import json
    monkeypatch.setattr(build, "CACHE", tmp_path / "bars")
    bars = _fake_bars(90)
    monkeypatch.setattr(tw, "fetch_history", lambda c, h, m: (list(bars), "TWSE"))
    monkeypatch.setattr(build.us, "fetch_history", lambda s, period="8mo": list(bars))
    monkeypatch.setattr(tw, "intraday_quotes", lambda items: {})
    d_old, d_new = bars[-3]["date"], bars[-1]["date"]
    for d, f in ((d_old, 100), (d_new, -100)):
        p = chipdata.cache_path("TWSE", "insti", d)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps({"2330": {"foreign": f, "trust": 50, "dealer": 0}}))
    data = build.build(dt.datetime(2026, 12, 17, 22, 0, tzinfo=TPE))
    snaps = {s["code"]: s["snapshots"] for s in data["stocks"]}["2330"]
    assert len(snaps) == build.SIM_DAYS and snaps[-1]["date"] == d_new
    by = {s["date"]: s for s in snaps}
    # 回測那天只看得到當天以前的法人資料：外資＋投信同買 15 分；最新一天外資賣超 → 8 分
    assert by[d_old]["chips"]["total"] == 15 and by[d_old]["chips"]["date"] == d_old
    assert by[d_new]["chips"]["total"] == 8
    # 指標也只用到當天以前的 K 棒
    assert by[d_old]["ind"]["close"] == bars[-3]["close"]


def test_history_rows_and_chip_window(tmp_path, monkeypatch):
    """history.json：每列欄位對得上，籌碼窗外的日子 chip=0，窗內是 [total, trap]。"""
    rows = []
    import random
    random.seed(1)
    p = 100.0
    d0 = dt.date(2025, 11, 1)
    bars = []
    for k in range(320):
        day = d0 + dt.timedelta(days=k)
        if day.weekday() >= 5:
            continue
        p *= 1 + random.uniform(-0.02, 0.022)
        bars.append({"date": day.isoformat(), "open": p, "high": p * 1.01, "low": p * 0.99, "close": round(p, 2), "volume": 1000 + k})
    row = build.history_row(bars, {"applicable": True, "total": 12, "trap": {"triggered": True}})
    assert len(row) == len(build.HIST_COLS)
    assert row[0] == bars[-1]["date"] and row[1] == bars[-1]["close"]
    col = build.HIST_COLS.index
    assert row[col("chip")] == [12, 1]
    assert row[col("red")] == (1 if bars[-1]["close"] > bars[-1]["open"] else 0)
    assert build.history_row(bars, None)[col("chip")] == 0
    assert build.history_row(bars, {"applicable": False})[col("chip")] == 0


def test_backfill_check_uses_dates_not_bar_count():
    """補過 40 個月（約 800 根）之後就只補最近 2 個月，不會每次重抓三年。"""
    today = dt.date(2026, 12, 21)
    bars = [{"date": "2023-08-01"}] + [{"date": "2026-12-18"}] * 801
    assert build.has_backfill(bars, today)
    assert not build.has_backfill([{"date": "2025-12-01"}] * 900, today)   # 根數夠但沒補到三年前
    assert not build.has_backfill([], today)
