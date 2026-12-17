# 看盤網站（第一階段）

追蹤名單、行情、技術指標（月線、均線排列、量比、RSI、支撐壓力、ATR 停損停利）、K 線圖。
GitHub Actions 每天跑兩次抓資料，網頁放 GitHub Pages，朋友開網址就能看。
**股數、成本只存在你自己的瀏覽器**，不會進 repo，朋友看不到。

## 部署（約 15 分鐘，建議用電腦操作）

1. **建 repo**：GitHub 右上角 ＋ → New repository，名字隨意（例如 `kanpan`），選 **Public**（免費帳號的 GitHub Pages 只支援公開 repo；裡面沒有你的持股，公開沒關係）。
2. **上傳檔案**（二選一）
   - 用 git（最穩）：
     ```bash
     cd stock-dashboard
     git init && git add . && git commit -m "init"
     git branch -M main
     git remote add origin https://github.com/<你的帳號>/kanpan.git
     git push -u origin main
     ```
   - 用網頁：repo 頁面 → Add file → Upload files，把資料夾內容拖進去。⚠ macOS 會隱藏 `.github` 資料夾，拖不到的話：Add file → Create new file，檔名輸入 `.github/workflows/update.yml`，把本專案同名檔案內容貼上。
3. **允許 Actions 寫回 repo**：Settings → Actions → General → Workflow permissions → 選 **Read and write permissions** → Save。
4. **開 Pages**：Settings → Pages → Source 選 **Deploy from a branch**，Branch 選 `main`、資料夾選 `/docs` → Save。幾分鐘後會給你網址 `https://<你的帳號>.github.io/kanpan/`。
5. **手動跑第一次**：Actions 分頁 → 「更新看盤資料」→ Run workflow。跑完點進去，最上面的 Summary 有「資料來源自我檢查」表，告訴你每個來源通不通。**第一次跑請把這張表截圖給 Claude。**

## 排程

| 台北時間 | 內容 |
|---|---|
| 週一～五 10:45 | 盤中版（台股用證交所盤中報價補今天的暫定 K 棒，量比會偏低） |
| 週日～四 21:45 | 收盤版 |

GitHub 排程常延遲 5～30 分鐘，所以提早 15 分鐘排。另外：**公開 repo 60 天沒有活動，GitHub 會自動停用排程**，收到通知信時到 Actions 頁按一下重新啟用即可。

## 改名單

編輯 `config/watchlist.json`，在 `stocks` 加一筆：

```json
{"code": "2317", "name": "鴻海", "market": "TWSE", "type": "台股個股"}
```

`type` 決定排序（台股ETF → 台股個股 → 美股ETF → 美股個股，新加的排在該組最後）。台股的 `market` 填錯也沒關係，程式會自動改試另一個市場。存檔後到 Actions 手動跑一次就會出現。

## 指標定義

- 月線＝20 日均線；剛站回／剛跌破＝昨天與今天相對月線的位置改變
- 量比＝今日量 ÷ 前 20 個交易日平均量（不含今日）；≥1.2 量能確認、≥1.5 爆大量（門檻在 `config/watchlist.json` 調）
- RSI(14)、ATR(14) 皆為 Wilder 平滑
- 支撐／壓力＝近 60 個交易日最低低點／最高高點
- 停損＝買進價−2×ATR；停利參考＝買進價＋2×ATR；移動停利線＝近 20 日最高收盤−2×ATR（試算）
- 有填成本就以成本當買進價，沒填就以最新價試算並標示「參考」
- ATR% 百分位＝今天 ATR% 在近 60 日的位置，用來判斷波動相對自己是高是低

指標都有手算核對的單元測試（`tests/test_indicators.py`），每次排程會先跑測試。

## 資料來源與限制

- 台股日 K：證交所、櫃買中心官網（政府資料開放授權，可再散布）
- 台股盤中：證交所基本市況報導端點（**不是正式 OpenAPI，格式可能無預警變動**）
- 美股：Yahoo Finance（yfinance，非官方，可能被限流）
- 抓不到的股票：顯示上次成功抓到的資料並標示，從沒抓到過就顯示「資料不足」，不補值

## 還沒做（後續階段）

籌碼評分、股癌話題、AI 建議、觀察候選、雙時段報告內容、未來三天事件、匯出圖片、評分標準分享區。

追蹤參考，非投資建議。
