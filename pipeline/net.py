"""HTTP 工具：同一主機節流、重試、瀏覽器 User-Agent。

證交所對短時間大量請求會暫時封鎖 IP（社群經驗約每 5 秒 3 次），
所以同一主機兩次請求之間至少間隔 MIN_GAP 秒。
"""
from __future__ import annotations

import random
import time
from urllib.parse import urlparse

import requests

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")
MIN_GAP = {"www.twse.com.tw": 4.0, "www.tpex.org.tw": 3.0, "mis.twse.com.tw": 2.0}
_last: dict[str, float] = {}
_session = requests.Session()
_session.headers.update({"User-Agent": UA, "Accept": "application/json, text/plain, */*"})


class FetchError(Exception):
    pass


def get_json(url: str, params: dict | None = None, retries: int = 2, timeout: int = 20):
    host = urlparse(url).netloc
    last_err = None
    for attempt in range(retries + 1):
        gap = MIN_GAP.get(host, 1.0)
        wait = _last.get(host, 0) + gap - time.time()
        if wait > 0:
            time.sleep(wait + random.uniform(0, 0.5))
        try:
            r = _session.get(url, params=params, timeout=timeout)
            _last[host] = time.time()
            r.raise_for_status()
            try:
                return r.json()
            except ValueError as e:  # 拿到 HTML：多半是網址錯或被擋，重試也沒用
                raise FetchError(f"{host}: 回應不是 JSON（HTTP {r.status_code}，網址可能已變更）") from e
        except FetchError:
            _last[host] = time.time()
            raise
        except Exception as e:  # noqa: BLE001 — 連線類錯誤才重試，最後統一回報
            _last[host] = time.time()
            last_err = e
            time.sleep(8 * (attempt + 1))
    raise FetchError(f"{host}: {type(last_err).__name__}: {last_err}")
