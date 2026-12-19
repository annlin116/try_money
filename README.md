# 大撈一筆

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

## 排程（cron-job.org）

不用 GitHub 內建排程（常延遲好幾小時），改由 cron-job.org 用 POST 呼叫 GitHub API 觸發 `update.yml`：

| 台北時間 | 內容 |
|---|---|
| 週一～五 10:55 | 盤中版（今天的 K 棒是暫定的，操盤手只試算不成交） |
| 週日～四 21:55 | 收盤版（操盤手在這次記帳） |

token 用 fine-grained、只開 try_money 的 Actions 讀寫權限；到期前要換新的。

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
- 支撐／壓力＝近 10 個交易日（約兩週）最低低點／最高高點，天數在 `config/watchlist.json` 的 `sr_days` 調
- 停損＝買進價−2×ATR；停利參考＝買進價＋2×ATR；移動停利線＝近 20 日最高收盤−2×ATR（試算）
- 有填成本就以成本當買進價，沒填就以最新價試算並標示「參考」
- ATR% 百分位＝今天 ATR% 在近 60 日的位置，用來判斷波動相對自己是高是低

指標都有手算核對的單元測試（`tests/test_indicators.py`），每次排程會先跑測試。

## 籌碼評分（台股個股，滿分 +30）

| 項目 | 分數 | 條件 |
|---|---|---|
| 法人 | +15 | 外資＋投信同日買超 |
| | +10 | 否則單一法人連買 ≥3 天 |
| | +8 | 否則單一法人買超 |
| 融資減肥 | +6 | 連續 5 個交易日融資餘額累計 −3% 以上、至少 3 天減少、同期股價 −2%～+5%（股價大跌造成的減少視為斷頭，不給分） |
| 千張大戶 | +4 | 集保千張以上持股比例較前一週上升 |
| 空方撤退 | +5 | 借券賣出餘額連續減少 ≥2 天且累計 −2% 以上 |
| 假偏多封頂 | 上限 +5 | 當沖比 >40%（>50% 強警戒），或疑似外資隔日沖 |

- 外資＝外陸資（不含外資自營商）＋外資自營商。
- 當沖比＝當沖成交股數 ÷ 當日成交股數。
- 疑似外資隔日沖是代理訊號（沒有分點資料）：外資買超佔當日成交量 ≥10%，且當沖比 ≥30% 或量比 ≥2。
- 籌碼資料日＝最近一個已公布三大法人的交易日；盤中版用的是前一交易日籌碼。各項若資料日不同會分別標示。
- 抓不到的項目顯示「資料不足」、給 0 分；四項全部抓不到時總分顯示「資料不足」而不是 0。
- 台股 ETF、美股顯示「籌碼面不適用」，不扣分。
- 門檻都在 `config/watchlist.json` 的 `chip_rules` 調整。

## 操盤手（模擬交易）

網站本身就是一個操盤手，規則寫在 `docs/rules.js`（瀏覽器和 `pipeline/sim.js` 共用），**全部是固定規則，不呼叫 AI**：

- 空手：買進標準全部符合 →「買進」台股 1 張、美股 2 股，以收盤價成交；否則「觀望」
- 持股中，依序：收盤跌破五日線 →「賣出」全部（進場當天不判斷）；漲到均價＋2×ATR 或 RSI>75 →「減碼」台股半張、美股 1 股（下次加碼前不重複）；再次全符合且比上次買價高 1×ATR →「加碼」台股半張、美股 1 股（最多 3 次）；其餘「續抱」
- 賣出後回到觀望
- 帳本在 `docs/data/sim.json`，每天收盤版跑完後記帳；第一次執行會用最近 8 個交易日回測，那些交易標「回測」
- 每天的指標與籌碼快照在 `docs/data/snapshots.json`（只用當天以前的資料，不偷看未來）
- 想重來：刪掉 `docs/data/sim.json` 再跑一次 workflow
- 存股模式（`style: "存股"`）：只加碼／減碼，跌破五日線不賣
- 手動新增／刪除持股：網站「模擬操盤」分頁的按鈕會改 `config/watchlist.json` 的 `trader_manual`，GitHub 收到後自動重跑（workflow 有 `push` 觸發，只看這個檔案）
- 按鈕需要 GitHub 金鑰：fine-grained token，只選 try_money，Contents: Read and write。存在你那台裝置的瀏覽器，朋友看不到也用不了

## 資料來源與限制

- 台股日 K：證交所、櫃買中心官網（政府資料開放授權，可再散布）
- 台股盤中：證交所基本市況報導端點（**不是正式 OpenAPI，格式可能無預警變動**）
- 美股：Yahoo Finance（yfinance，非官方，可能被限流）
- 籌碼：證交所 T86（三大法人）、MI_MARGN（融資）、TWT93U（借券賣出）、TWTB4U（當沖）；櫃買中心三大法人、融資、借券賣出；集保個股查詢頁（近 4 週千張大戶，每次只補缺的週）
- **已知缺口**：櫃買的個股當沖表還沒找到穩定的資料端點，所以上櫃股（目前是富喬）的當沖比與假偏多檢查顯示「資料不足」
- 借券、融資在晚上 9 點多才公布，夜間排程若太早會先用前一天的，下次排程自動補上
- 抓不到的股票：顯示上次成功抓到的資料並標示，從沒抓到過就顯示「資料不足」，不補值

## 還沒做（後續階段）

股癌話題、觀察候選、雙時段報告內容、未來三天事件、匯出圖片、評分標準分享區。

追蹤參考，非投資建議。
