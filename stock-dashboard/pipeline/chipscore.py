"""台股個股籌碼評分（滿分 +30）。純計算，不抓資料。

規則（見規格第 5 節）：
  法人（最高 +15）：外資＋投信同日買超 +15；否則單一法人連買 ≥3 天 +10；否則單一法人買超 +8
  融資減肥 +6：近 5 日融資餘額累計減少 ≥3%、5 天中至少 3 天減少、同期股價橫盤或微漲
  千張大戶 +4：千張大戶持股比例較前一週上升
  空方撤退 +5：借券賣出餘額連續減少 ≥2 天且累計降幅 ≥2%
  假偏多封頂：當沖比 >40%（>50% 強警戒），或疑似外資隔日沖 → 總分封頂 +5
抓不到的項目標「資料不足」、給 0 分，絕不推測。
"""
from __future__ import annotations

DEFAULTS = {
    "margin_drop_pct": 3.0,           # 融資 5 日累計減少門檻（%）
    "margin_flat_range": [-2.0, 5.0], # 同期股價漲跌幅視為「橫盤或微漲」的範圍（%）
    "sbl_drop_pct": 2.0,
    "daytrade_warn": 40.0,
    "daytrade_strong": 50.0,
    "cap_score": 5,
    # 疑似外資隔日沖代理訊號：外資買超佔當日成交量 ≥ X%，且（當沖比 ≥ Y% 或 量比 ≥ Z）
    "hot_foreign_pct_of_volume": 10.0,
    "hot_daytrade_pct": 30.0,
    "hot_volume_ratio": 2.0,
}


def _fmt_lots(x: float) -> str:
    return f"{x:+,.0f} 張"


def _streak(dates, insti, key) -> int:
    n = 0
    for d in reversed(dates):
        v = insti.get(d)
        if not v or v.get(key) is None or v[key] <= 0:
            break
        n += 1
    return n


def score_insti(dates, insti) -> dict:
    d = dates[-1]
    today = insti.get(d)
    comp = {"name": "法人", "max": 15, "score": 0, "date": d, "flags": []}
    if not today:
        comp.update(insufficient=True, evidence="三大法人資料不足")
        return comp
    f, t = today.get("foreign"), today.get("trust")
    fs, ts = _streak(dates, insti, "foreign"), _streak(dates, insti, "trust")
    # 連買天數受限於手上有幾天資料；天數不足時如實註明
    have = sum(1 for x in dates if insti.get(x))
    parts = [f"外資 {_fmt_lots(f)}" + (f"（連買 {fs} 天）" if fs >= 2 else ""),
             f"投信 {_fmt_lots(t)}" + (f"（連買 {ts} 天）" if ts >= 2 else "")]
    if f > 0 and t > 0:
        comp["score"] = 15
        comp["rule"] = "外資＋投信同買"
    elif max(fs, ts) >= 3:
        comp["score"] = 10
        comp["rule"] = f"{'外資' if fs >= ts else '投信'}連買 {max(fs, ts)} 天"
    elif f > 0 or t > 0:
        comp["score"] = 8
        comp["rule"] = f"{'外資' if f > 0 else '投信'}買超"
    else:
        comp["rule"] = "外資、投信皆未買超"
    if t > 0:
        prev = insti.get(dates[-2]) if len(dates) >= 2 else None
        if prev and prev.get("trust") is not None and prev["trust"] <= 0:
            comp["flags"].append("投信剛轉買")
        if ts >= 3:
            comp["flags"].append(f"投信連買 {ts} 天")
    comp["evidence"] = "、".join(parts) + (f"（僅有 {have} 天法人資料）" if have < 3 else "")
    return comp


def score_margin(dates, margin, closes, cfg) -> dict:
    comp = {"name": "融資減肥", "max": 6, "score": 0, "date": None, "flags": []}
    # 以最近一個有融資資料的交易日為終點，往前取連續 5 個交易日；中間缺任何一天就不算
    have = [i for i, d in enumerate(dates) if margin.get(d)]
    window = dates[have[-1] - 4: have[-1] + 1] if have and have[-1] >= 4 else []
    if len(window) < 5 or not all(margin.get(d) for d in window):
        n = sum(1 for d in window if margin.get(d)) if window else len(have)
        comp.update(insufficient=True, evidence=f"融資資料不足（需連續 5 個交易日，目前 {n} 天）")
        return comp
    comp["date"] = window[-1]
    start = margin[window[0]]["prev"]
    end = margin[window[-1]]["today"]
    if not start:
        comp.update(insufficient=True, evidence="融資餘額為 0，無法計算")
        return comp
    chg = (end / start - 1) * 100
    down_days = sum(1 for d in window if margin[d]["today"] < margin[d]["prev"])
    c0 = closes.get(_day_before(dates, window[0]))
    c1 = closes.get(window[-1])
    pchg = (c1 / c0 - 1) * 100 if c0 and c1 else None
    ev = f"5 日融資 {start:,.0f}→{end:,.0f} 張（{chg:+.1f}%）、{down_days}/5 天減少"
    ev += f"、同期股價 {pchg:+.1f}%" if pchg is not None else "、同期股價資料不足"
    comp["evidence"] = ev
    lo, hi = cfg["margin_flat_range"]
    if chg <= -cfg["margin_drop_pct"] and down_days >= 3:
        if pchg is None:
            comp["flags"].append("股價資料不足，無法排除斷頭，不給分")
        elif pchg < lo:
            comp["flags"].append("融資減少但股價下跌，可能是斷頭，不算籌碼乾淨")
        elif pchg > hi:
            comp["flags"].append("融資減少但股價大漲，非橫盤，不給分")
        else:
            comp["score"] = 6
    return comp


def _day_before(dates, d):
    i = dates.index(d)
    return dates[i - 1] if i > 0 else None


def score_tdcc(weeks) -> dict:
    comp = {"name": "千張大戶", "max": 4, "score": 0, "flags": []}
    if len(weeks) < 2:
        comp.update(insufficient=True, date=weeks[-1][0] if weeks else None,
                    evidence=f"千張大戶週資料不足（需 2 週，目前 {len(weeks)} 週）")
        return comp
    (d0, p0), (d1, p1) = weeks[-2], weeks[-1]
    comp["date"] = d1
    comp["evidence"] = f"千張大戶持股 {p0:.2f}% → {p1:.2f}%（{p1 - p0:+.2f} 個百分點，週資料 {d0}→{d1}）"
    if p1 > p0:
        comp["score"] = 4
    return comp


def score_sbl(dates, sbl, cfg) -> dict:
    comp = {"name": "空方撤退", "max": 5, "score": 0, "flags": []}
    series = [(d, sbl[d]) for d in dates if sbl.get(d) is not None]
    if len(series) < 3:
        comp.update(insufficient=True, date=series[-1][0] if series else None,
                    evidence=f"借券賣出餘額資料不足（需 3 天，目前 {len(series)} 天）")
        return comp
    comp["date"] = series[-1][0]
    streak = 0
    for i in range(len(series) - 1, 0, -1):
        if series[i][1] < series[i - 1][1]:
            streak += 1
        else:
            break
    base = series[-1 - streak][1]
    end = series[-1][1]
    drop = (1 - end / base) * 100 if base else 0.0
    comp["evidence"] = (f"借券賣出餘額連續減少 {streak} 天" + (f"、累計 -{drop:.1f}%" if streak else "")
                        + f"（目前 {end / 1000:,.0f} 張）")
    if streak >= 2 and drop >= cfg["sbl_drop_pct"]:
        comp["score"] = 5
    return comp


def trap_check(date, insti, daytrade, volume_lots, volume_ratio, cfg) -> dict:
    """假偏多檢查。回傳 {daytrade_ratio, level, suspected_hot_foreign, triggered, notes}。"""
    out = {"date": date, "daytrade_ratio": None, "level": None,
           "suspected_hot_foreign": False, "triggered": False, "notes": []}
    dt_shares = daytrade.get(date)
    if dt_shares is not None and volume_lots:
        r = dt_shares / (volume_lots * 1000) * 100
        out["daytrade_ratio"] = r
        if r > cfg["daytrade_strong"]:
            out["level"] = "強警戒"
        elif r > cfg["daytrade_warn"]:
            out["level"] = "警戒"
    else:
        out["notes"].append("當沖資料不足")
    f = (insti.get(date) or {}).get("foreign")
    if f is not None and f > 0 and volume_lots:
        share = f / volume_lots * 100
        hot_dt = out["daytrade_ratio"] is not None and out["daytrade_ratio"] >= cfg["hot_daytrade_pct"]
        hot_vol = volume_ratio is not None and volume_ratio >= cfg["hot_volume_ratio"]
        if share >= cfg["hot_foreign_pct_of_volume"] and (hot_dt or hot_vol):
            out["suspected_hot_foreign"] = True
            why = [f"外資買超佔成交量 {share:.0f}%"]
            if hot_dt:
                why.append(f"當沖比 {out['daytrade_ratio']:.0f}%")
            if hot_vol:
                why.append(f"量比 {volume_ratio:.1f}")
            out["notes"].append("疑似外資隔日沖（代理訊號，無分點資料）：" + "、".join(why))
    out["triggered"] = out["level"] is not None or out["suspected_hot_foreign"]
    return out


def score_stock(dates, insti, margin, sbl, daytrade, bars_by_date, tdcc_weeks,
                volume_ratio_on_date=None, cfg=None) -> dict:
    """dates：截至籌碼日（含）的交易日，由舊到新。bars_by_date：{date: bar}。"""
    cfg = {**DEFAULTS, **(cfg or {})}
    d = dates[-1]
    closes = {k: v["close"] for k, v in bars_by_date.items()}
    comps = [score_insti(dates, insti), score_margin(dates, margin, closes, cfg),
             score_tdcc(tdcc_weeks), score_sbl(dates, sbl, cfg)]
    raw = sum(c["score"] for c in comps)
    vol = (bars_by_date.get(d) or {}).get("volume")
    trap = trap_check(d, insti, daytrade, vol, volume_ratio_on_date, cfg)
    total = min(raw, cfg["cap_score"]) if trap["triggered"] else raw
    warnings = []
    if trap["level"]:
        warnings.append(f"當沖比 {trap['daytrade_ratio']:.0f}%（{trap['level']}）")
    warnings += [n for n in trap["notes"] if n.startswith("疑似")]
    if trap["triggered"]:
        warnings.append(f"假偏多警戒：籌碼分封頂 +{cfg['cap_score']}，留意隔天開高倒貨風險")
    if all(c.get("insufficient") for c in comps):
        total = raw = None  # 全部抓不到時不顯示 0 分，顯示資料不足
    return {
        "applicable": True,
        "date": d,
        "total": total,
        "raw_total": raw,
        "capped": bool(trap["triggered"] and raw is not None and raw > cfg["cap_score"]),
        "max": 30,
        "components": comps,
        "trap": trap,
        "warnings": warnings,
        "insufficient": [c["name"] for c in comps if c.get("insufficient")],
    }
