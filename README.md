# model-gateway

通用的模型閘道：管理多個 CLI 模型帳號（支援 agy 與 claude 兩種供應商，照模型名稱分流），依規則挑帳號，同一帳號同一時間只給一方使用，可把帳號整個借出，並留下請求與借出紀錄。

## 它解決什麼問題

手上有好幾個訂閱帳號的 CLI 模型時，常見的麻煩是：

- 好幾支程式、好幾台機器都想用這些帳號，沒人統一挑帳號，額度被亂燒，有的帳號早早見底，有的一直閒著。
- 同一個帳號被兩個程序同時使用，會互相打架：額度算不準，登入資訊（token）被兩邊同時更新還可能失效。
- 呼叫端要自己處理「這個帳號額度沒了就換下一個」「呼叫失敗要不要重試」這些重複的事。

閘道把這些集中起來：呼叫端只要帶金鑰送一個請求（或借走整個帳號），閘道負責挑帳號、持鎖、重試、記錄。

## 安裝

需要 Node 22 以上，只用內建模組，不需要安裝套件。本機直接跑：

```
cp config.example.json config.json   # 改成自己的帳號與路徑
GATEWAY_CONFIG=./config.json node src/server.mjs
npm test
```

裸跑時預設只監聽 `127.0.0.1`；要改監聽位址設環境變數 `GATEWAY_HOST`。

### 用 Docker 部署

```
docker build -t model-gateway .
# 或直接
docker compose up -d --build
```

- 映像基底是 `node:22-slim`，裝了 `util-linux`（提供 `flock`），以 uid／gid 1000 執行，可用 build 參數 `APP_UID`、`APP_GID` 改成跟主機使用者一致（compose 讀 `APP_UID`、`APP_GID`，請寫進同一資料夾的 `.env`）。映像內 `GATEWAY_HOST=0.0.0.0`，容器內監聽所有介面，其他容器才連得到；對外開放與否由 compose 的 `ports` 決定。
- 映像不含 agy。把主機上 agy 所在的資料夾唯讀掛到 `/opt/agy/bin`，Dockerfile 已把它放進 `PATH`。若 agy 執行檔是符號連結，連結指向的目標也必須在掛進去的資料夾內，否則容器裡連結會斷。
- `docker-compose.yml` 是範例：加入外部網路 `nginx_bridge_network`（要先建好）、只把埠綁在 `127.0.0.1:8790`、掛載放 `config.json` 的資料夾 `/app/conf`（唯讀，環境變數 `GATEWAY_CONFIG=/app/conf/config.json`）、`data/`（讀寫）、每個帳號的 home、**放鎖檔的資料夾**與 agy 資料夾。檔裡的 `/srv/...`、`/opt/agy/bin` 都是範例路徑，請換成自己的；設定檔裡的路徑要寫成「容器內」的路徑。
- 管理頁一律經 nginx 用 HTTPS 連；設了 `publicPrefix` 時 cookie 帶 `Secure`，用純 http 連會登入不了。
- 容器有 `HEALTHCHECK`，檢查 `GET /health`。
- 放在 nginx 後面請參考 `deploy/nginx-location.example`，並把設定的 `publicPrefix` 設為 `/gateway`。

### 帳號怎麼登入

每個帳號一個獨立的 home 資料夾，用 CLI 自己的登入流程，把 `HOME` 指到該資料夾執行一次：

```
mkdir -p /srv/agy-homes/a
HOME=/srv/agy-homes/a agy        # 照畫面指示完成登入，之後登入資訊就存在這個資料夾
```

每個帳號重複一次（不同的 home），並在設定檔 `accounts[].home` 指到對應資料夾。登入完成後再讓閘道使用；不要在閘道運作時用同一個 home 手動跑 CLI，要跑就先 `flock` 該帳號的鎖檔（見下面「鎖」）。

claude 帳號用 `CLAUDE_CONFIG_DIR` 指到各自的資料夾，執行一次 `claude` 照畫面指示登入：

```
mkdir -p /srv/claude-homes/c
CLAUDE_CONFIG_DIR=/srv/claude-homes/c claude   # 照畫面登入，登入資訊存在這個資料夾
```

設定檔 `accounts[].home` 填這個資料夾，`provider` 填 `claude`。

## 設定檔 config.json

範例見 `config.example.json`。路徑一律是閘道看到的路徑（容器部署就是容器內路徑）。

| 欄位 | 說明 | 預設 |
| --- | --- | --- |
| `port` | 監聽埠 | `8790` |
| `accounts` | 帳號清單，見下表 | 空 |
| `claudeBin` | claude 執行檔路徑（容器部署時是容器內路徑） | `claude` |
| `blockedModels` | 額外封鎖的模型名稱清單（結尾 `*` 是前綴比對，大小寫與前後空白不計）。內建一律封鎖 `fable` 與 `claude-fable` 開頭的所有寫法（例如 `fable[1m]`、`claude-fable-5`），這個清單只能加、不能把內建的拿掉；封鎖的模型不會派給任何帳號 | 空 |
| `thresholds.min5h` | 五小時剩餘百分比低於此值的帳號排除 | `15` |
| `thresholds.reserveWeek` | 週剩餘百分比低於此值的帳號只給 `priority` 金鑰用 | `20` |
| `retentionDays` | 請求紀錄保留天數，過期自動刪 | `7` |
| `dataDir` | 資料庫與暫存狀態資料夾（要可寫），資料庫檔權限 600；容器部署請填 `/app/data`，與 compose 掛載一致 | `./data` |
| `leanWorkspace` | 精簡模式（`lean`）agy 的工作區（絕對路徑），啟動時自動建好 `.agents/agents/leanjson.md`，其他什麼都不放；所有 agy 帳號共用 | `dataDir` 底下的 `lean-ws` |
| `lockWaitSec` | 代跑時等一把鎖最多幾秒，等不到換下一個帳號 | `60` |
| `keepOneForChat` | `true` 時，借出（`/v1/lease`，含 `priority` 金鑰）只在「借出後還留著至少一個別的啟用帳號能代跑文字呼叫」時才成功。能代跑＝不在冷卻、沒被借出、五小時剩餘不低於 `min5h`（或未知）、週額度大於 0（或未知）；只看同一個供應商的帳號，而且額度還沒進快取的帳號當作「不知道」、不算能代跑（閘道不會為了知道而去查它）；只是正在代跑一次短呼叫的帳號算能代跑。不符合就回 429 `busy`，帶 `why: "keep_for_chat"` 與 `retryAt`（別的帳號最早恢復的時間：借據到期、冷卻結束或額度重置；不知道就 60 秒後） | `false` |
| `publicPrefix` | 放在反向代理子路徑時填，例如 `/gateway`（只接受 `/` 開頭、每段限英數與 `._~-`，不合法拒絕啟動）；所有連結、表單、轉址與 cookie 路徑都帶這個前綴，cookie 加 Secure | 空字串 |
| `trustedProxies` | 對端位址符合這個清單，才採用 `X-Real-IP` 當用戶端 IP。每項可為精確 IP 或 CIDR（IPv4、IPv6 皆可，例如 `172.16.0.0/12`、`::1/128`）。**放在 docker 的 nginx 後面時，nginx 是從 docker 網段（常見 172.x）連進來的，只留 loopback 的話所有訪客會被當成同一個 IP**，請加上該網路的網段（用 `docker network inspect nginx_bridge_network` 查 Subnet，或用 `docker network create --subnet` 固定網段）。 | `["127.0.0.1","::1"]` |
| `admin.user` | 管理頁帳號 | `admin` |
| `admin.passwordHash` | 管理頁密碼雜湊，見「管理頁」 | 空（任何人都登不了） |
| `admin.sessionSecret` | session 簽章用的隨機長字串 | 空（任何人都登不了） |

`thresholds` 也可在管理頁改，存進資料庫後蓋過設定檔的值，下一次挑帳號就生效。

`accounts[]` 的欄位：

| 欄位 | 說明 |
| --- | --- |
| `name` | 帳號名稱（必填，唯一）；API 與紀錄都用這個名稱識別帳號 |
| `label` | 管理頁顯示用的名稱（選填，60 字以內），例如「主要帳號」。有填時管理頁以 label 為主、`name` 小字附在旁邊；沒填只顯示 `name`。API 回應不含 label |
| `provider` | `agy`（預設）或 `claude`。claude 帳號的 `home` 當作 `CLAUDE_CONFIG_DIR`，額度用 `claude -p /usage` 查 |
| `models` | 這個帳號允許的模型名稱清單（結尾 `*` 是前綴比對，例如 `claude-sonnet-*`）；沒寫＝不限。`provider` 是 `claude` 時必填。帳號只會被派到清單內的模型，封鎖清單永遠優先 |
| `home` | 這個帳號的 home 資料夾（必填），執行 CLI 時 `HOME` 指向這裡 |
| `lockFile` | 這個帳號的主機鎖檔（必填，必須事先存在） |
| `callerHomes` | 借出帳號時，回給各呼叫端的 home 路徑對照，例如 `{ "caller-1": "/path/on/caller" }`。呼叫端可能是用不同路徑看到同一份登入檔（例如另一台機器、另一個掛載點）。借出時閘道把整份對照原樣放在 `homes` 回傳，呼叫端自己挑要用的那一個；沒設就是空物件 |
| `mcpOff` | 代跑文字呼叫前要暫時關掉的 MCP 伺服器名稱清單，見下面 `mcpOff` 一節；沒寫就不關 |
| `enabled` | `false` 就停用，不會被挑到（預設 `true`） |

## API

所有 `/v1/*` 都要帶 `Authorization: Bearer <金鑰>`。金鑰在管理頁發，有兩種身分：`normal` 與 `priority`。金鑰可另外設成「不存內文」（建立時勾選，或在金鑰清單切換）：該金鑰的請求紀錄只留時間、帳號、成敗、原因、耗時與 task，`prompt`、`response` 一律存空值。請求本體是 JSON，上限 1 MB（`/v1/chat` 因為可附圖放寬到 4 MB，但 `prompt` 本身仍最多 1 MB）。金鑰錯誤或沒帶回 401 `{ "ok": false, "reason": "unauthorized" }`。

| 方法與路徑 | 用途 |
| --- | --- |
| `GET /health` | 不需金鑰，回 `{ "status": "ok" }` |
| `POST /v1/chat` | 閘道代跑一次呼叫（文字，claude 模型可附一張圖） |
| `POST /v1/lease` | 借出一個帳號，借出期間閘道持有該帳號的鎖 |
| `POST /v1/lease/<leaseId>/return` | 歸還 |
| `POST /v1/usage/report` | 呼叫端回報自己用掉的一次呼叫（只留紀錄） |
| `GET /v1/accounts` | 各帳號的額度與狀態 |

### POST /v1/chat

請求：

```
{ "prompt": "...", "model": "...", "task": "標籤", "timeoutSec": 180, "waitSec": 60, "schema": { ... },
  "image": { "data": "<base64>", "type": "png" }, "prefer": ["帳號名"], "only": ["帳號名"] }
```

- `prompt`、`model` 必填；`task` 只是紀錄用的標籤（預設 `chat`）。
- `timeoutSec` 範圍 1 到 300（預設 180）；`waitSec` 是等鎖最多幾秒，範圍 0 到 120（預設 60，要快回的呼叫帶小一點）。
- `schema` 可為物件或字串；有帶的話要求模型回符合的 JSON。
- `image`（選填）：附一張圖讓模型看。`type` 只收 `png`、`jpeg`（`jpg` 也可）、`webp`；`data` 是標準 base64（不帶 `data:` 前綴），解碼後最多 2 MB，檔頭要跟 `type` 對得上。資料不對回 400 `bad_image`，太大回 400 `image_too_large`，都不碰帳號。只有 claude 模型讀得了圖：送給 agy 模型回 400 `image_unsupported`（不會把圖丟掉只跑文字）。claude 帳號收到圖時改用 `claude -p --input-format stream-json --output-format stream-json`，圖跟提示包成一則訊息從 stdin 送進去，工具照樣全關，不開 Read、不寫暫存檔。請求紀錄的 `prompt` 欄位只存提示加一行 `[附圖 png 12 KB]`，不存圖。`image: null` 當作沒帶。
- `prefer`（選填）：帳號名稱陣列，規則同 `/v1/lease` 的 `prefer`（只在可用的帳號裡調順序，最多 10 個非空字串，其他格式回 400 `bad_request`）。例如兩個 claude 帳號都允許 `sonnet`，要先用其中一個就帶它的名字；那個帳號忙或被排除時照常換別的。
- `only`（選填）：帳號名稱陣列，格式同 `prefer`。給了就**只**在這些帳號裡挑，不會換到別的帳號：指定的帳號忙回 429 `busy`、被排除回 429 `reserve`／`unavailable`、跑了失敗回 502 `all_failed`（或 `bad_output` 等原本的結果）。指定的名字都不存在，或都不是這個 `model` 的供應商、不允許這個 `model`，回 400 `no_account`。`[]`、`null` 當作沒給。可跟 `prefer` 一起用（`only` 先篩、`prefer` 再排順序）。
- 照 `model` 決定供應商：`haiku`、`sonnet`、`opus` 與 `claude-` 開頭的名稱派給 claude 帳號，其他名稱派給 agy 帳號。封鎖的模型（含 `fable` 各種寫法與 `blockedModels`）先被擋掉，不會走到這一步。請求紀錄的 provider 欄位記實際用的供應商。
- `provider`（選填）：`agy` 或 `claude`，蓋過上一條照名稱的分流，其他值回 400 `bad_request`。用途是 agy 裡也有的 Claude 模型（例如 `claude-sonnet-5-5-low`）：不帶會派給 claude 帳號，帶 `"provider": "agy"` 才走 agy 帳號。不帶跟以前完全一樣。
- `respectReserve`（選填）：只有 `true` 才算。`priority` 金鑰這一次也照週保留線（`thresholds.reserveWeek`）排除帳號，而且全被排除時不硬用，回 429 `reserve`（或 `unavailable`），等於這一次挑帳號時當成 `normal`。給「可以晚一點、或有別的備援」的呼叫用，把保留線以下的額度留給真正急的 `priority` 呼叫。不帶或 `false` 跟以前一樣；全域門檻數字不變。
- `lean`（選填，布林值，其他型別回 400 `bad_request`）：`true`＝純聊天（文字進、文字或 JSON 出、不需工具），走精簡模式省 token。agy 改用自訂 agent `leanjson`（`excludeDefaultComponents: true`、工具只留 `finish`、不繼承 MCP 與個人自訂），工作目錄是只放這份 agent 檔的空資料夾（`leanWorkspace`），並用 `--settings` 只在這次呼叫信任它（不改帳號的 settings.json）；固定開銷約 1.6 萬 → 1,100 token，`schema` 照常可用。claude 加 `--system-prompt "Answer the user directly." --disable-slash-commands`（工具本來就全關），約 3,000 → 560 token。要讀寫檔、跑指令的呼叫不要帶。不帶或 `false` 跟以前完全一樣。挑帳號、冷卻、用量與「不存內文」都不受影響；請求紀錄的 `lean` 欄只記這次有沒有帶（管理頁標「精簡」）。量測見 `docs/agy-overhead-2026-12-10.md`。
- `minWeek`（選填）：0 到 100 的整數，週剩餘低於它的帳號不算候選（額度未知的不擋），`priority` 也不硬用；全被擋回 429 `{ "reason": "reserve", "why": "min_week" }`。其他格式回 400 `bad_request`。不帶等於 0。
- **agy 帳號有兩條獨立額度**：`agy -p /usage` 的 `Gemini Models` 與 `Claude and GPT models`。agy 帳號跑 `claude-`、`gpt` 開頭的模型時，五小時門檻、週保留線、`minWeek` 都看 `Claude and GPT models` 那條；撞額度的冷卻也分開記（Gemini 記在帳號名稱，Claude／GPT 記在 `帳號名:cg`），Gemini 用光不會擋到 agy 裡的 Claude，反過來也一樣。agy 裡的 Claude 模型帶 `schema` 時，結果取 agy 輸出的 `structured_output`。挑帳號的順序也分開：Gemini 照舊週重置早的先用；Claude／GPT 那條照剩餘額度排（五小時與每週取較低者，剩得多的先用），讓幾個帳號輪流扛（亞澤 12-10：a 的 Claude 額度 40 分鐘用掉一半、b 幾乎沒動）。

成功回 200：

```
{ "ok": true, "text": "...", "json": { ... }, "account": "a", "ms": 1234 }
```

`json` 只在有帶 `schema` 且解析成功時出現。呼叫端中途斷線，閘道會中止並殺掉該次 agy 程序群組。

失敗：

| 狀態 | 回應 | 意思 |
| --- | --- | --- |
| 200 | `{ "ok": false, "reason": "bad_output" }` | 模型回的 JSON 壞掉或不符 `schema`；不重試、不換帳號 |
| 400 | `bad_request`、`bad_json` | 缺必填欄位（`model` 是空字串或全空白也算）、本體不是 JSON 物件 |
| 400 | `bad_model` | `model` 在封鎖清單內（含 fable 各種寫法），或沒有任何帳號允許它：直接回，不碰帳號池，只留一筆請求紀錄。另外也用於 `model` 名稱失效（例如供應商下架或改名，agy 回 `invalid model selection`／`not recognized as a known model`）；每個帳號結果都一樣，所以不換帳號、只試一個。呼叫端要改模型名稱，建議把這個結果當成要馬上通知人的警報 |
| 400 | `no_account` | `only` 指定的帳號都不存在或不允許這個 `model` |
| 400 | `bad_image`、`image_too_large`、`image_unsupported` | `image` 資料不對、解碼後超過 2 MB、送給不能讀圖的 agy 模型（見上面 `image`） |
| 401 | `unauthorized` | 金鑰無效 |
| 413 | `too_large` | 本體超過上限，或 `prompt` 超過 1 MB |
| 429 | `reserve` | 所有帳號都被排除，而這把金鑰是 `normal`（`priority` 不會得到這個結果，會照順序硬用） |
| 429 | `unavailable` | 沒有帳號可用（例如全部停用或冷卻中），可能帶 `retryAt`（毫秒時間戳） |
| 429 | `busy` | 帳號都忙，等鎖等到 `waitSec` 仍拿不到，一個帳號都沒試到。帶 `retryAt`：有帳號借出時是最早的借據到期時間，否則是 60 秒後 |
| 502 | `all_failed` | 至少試過一個帳號，而拿得到鎖的帳號都試過一次仍失敗 |
| 500 | `lock_error`、`internal` | 鎖或閘道內部錯誤 |

閘道自己決定的結果（`reserve`、`unavailable`、`busy`）一律 429，呼叫端可據此決定「今天先不做」或稍後再試。

重試規則：只有連線、程序錯誤、逾時與撞額度上限才換帳號重試，每個帳號最多試一次；回應格式壞掉（`bad_output`）與模型名稱失效（`bad_model`）不重試。撞額度上限時該帳號冷卻到 `/usage` 回報的重置時間（五小時與每週取較早且晚於現在的那個），查不到就冷卻 1 小時，冷卻存資料庫。

### POST /v1/lease 與歸還

借出整個帳號給呼叫端自己用（例如呼叫端要直接跑互動式 CLI）：

```
POST /v1/lease        { "task": "標籤", "minutes": 30, "waitSec": 60, "where": "借去哪裡", "provider": "agy", "model": "...", "strict": false, "prefer": ["帳號名"], "only": ["帳號名"] }
-> 200 { "leaseId": 17, "account": "a", "provider": "agy", "homes": { "caller-1": "/path/on/caller" } }

POST /v1/lease/17/return   { "ok": true, "ms": 4200 }
-> 200 { "ok": true }
```

- `minutes` 範圍 1 到 1440（預設 30）。借出期間閘道真的持有該帳號的鎖。
- 超過 `minutes` 加 5 分鐘還沒歸還，閘道收回、記一筆、放開鎖（每分鐘檢查一次）。收回後才到的歸還回 409 `reclaimed`；持鎖程序被殺則為 `lock_lost`；找不到借據回 404 `not_found`。
- 只有借出時用的那把金鑰能歸還；用別的金鑰歸還回 403 `not_owner`，借據不動。
- 借不到時與 chat 相同：429 `reserve`／`unavailable`／`busy`，500 `lock_error`／`internal`。`busy` 一樣帶 `retryAt`：有帳號借出時是最早的借據到期時間，否則是 60 秒後。
- `homes` 是這個帳號整份 `callerHomes` 對照，呼叫端自己挑要用的路徑。
- `where`（選填）：如果是任一帳號 `callerHomes` 裡有值（非空字串）的鍵，只借 `callerHomes` 有這個鍵的帳號（例如 `jinn` 只會借到有 `jinn` home 的帳號）；同供應商、model 允許的帳號一個都沒有就回 400 `no_home`（設定對不上，重試也一樣，所以不是 429）。有這個 home 但正忙或被排除的帳號照舊回 429。`where` 不是任何帳號的鍵時只當紀錄用的標籤，不篩帳號（例如 `repair`、`kb-exp`，它們自己拿 `homes.host`）。
- `provider`（`agy` 或 `claude`，預設 `agy`，其他值回 400 `bad_request`）決定借哪一種帳號；回應的 `provider` 是借到的帳號的供應商。
- `prefer`（選填）：帳號名稱陣列，最多 10 個非空字串，其他格式回 400 `bad_request`。在「本來就借得到」的帳號（同供應商、model 允許、門檻與 `strict` 規則不變、沒被借出、沒冷卻）之中，`prefer` 裡的先試，照給的順序，之後才是一般排序（週額度最早重置的先等）。`prefer` 不會讓借不到的帳號變成借得到（冷卻中、五小時低於 `min5h` 且 `strict`、已借出、model 不允許的都照舊排除，改借別的帳號）；不認得的名字直接忽略。
- `only`（選填）：只借這些帳號，規則同 `/v1/chat` 的 `only`：指定的帳號都借不到回 429（不借別的），名字都對不上回 400 `no_account`。
- `respectReserve`、`minWeek`（選填）：規則同 `/v1/chat`。例如試玩帶 `"minWeek": 40`：週額度剩不到 40% 就借不到（429 `reserve`、`why: "min_week"`），留給文字回覆。借帳號沒有 `model`，看的是 Gemini 那條。
- `model` 選填：帶了就只借允許該模型的帳號；模型在封鎖清單內，或沒有任何該供應商的帳號允許它，回 400 `bad_model`。沒帶就不看模型。借出後借用者拿到 HOME 自己跑 CLI，撞到模型名稱失效要自己辨認（agy 是 `invalid model selection`／`not recognized as a known model` 訊息）。
- `strict` 只有 `true` 才算：開了以後，帳號全被排除（例如週額度低於保留線）時即使是 `priority` 金鑰也不硬借，回 429 `unavailable`；沒開的 `priority` 金鑰維持原本「照順序硬用」。
- 閘道重開（或當掉後再起來）時，還沒過期（借出時間＋`minutes`＋5 分鐘還在未來）的借據會重新拿鎖並握到歸還或到期，跟原本一樣可以歸還；重新拿到鎖之前這個帳號不會交給別人。接回的借據不還原 MCP（借用者可能正在用），留給歸還後下一次 chat 開頭還原；還有 MCP 狀態檔沒還原的帳號不會被借出。已經過期、或等不到鎖的借據標成 `restart`。

### POST /v1/usage/report

`{ "task": "...", "provider": "agy", "account": "a", "ms": 1200, "ok": true }`，只寫一筆紀錄，回 `{ "ok": true }`。

### GET /v1/accounts

回陣列，每個帳號：`name`、`provider`（`agy` 或 `claude`）、`enabled`、`five`、`week`（剩餘百分比或 `null`）、`fiveReset`、`weekReset`（毫秒時間戳）、`usageAgeMin`（快取多久）、`cooling`、`coolUntil`、`cgFive`、`cgWeek`、`cgWeekReset`、`cgCoolUntil`（agy 帳號 `Claude and GPT models` 那條額度與冷卻，沒有就是 `null`）、`leased`、`leaseTask`。不含路徑與 home。

只讀快取、立刻回應；背景每 2 分鐘更新閒置帳號的額度（啟動時先更新一次）。帳號被借出、正在跑、還原中，或鎖被別的程序拿著時不更新，`usageAgeMin` 會照實變大。

## 帳號挑選規則

規則如下：

1. 排除：五小時剩餘低於 `min5h`（預設 15%）、週額度用光、冷卻中、停用。
2. 剩下的帳號中，**週重置日期最早的先用**；同一天的，**週剩餘最多的先用**。
3. 週剩餘低於 `reserveWeek`（預設 20%）的帳號保留給 `priority` 金鑰，`normal` 不使用。
4. 查不到用量的帳號視為可用（快取超過 30 分鐘也視為查不到），排在有資訊的後面。
5. 全部被排除時：`priority` 照第 2 步順序照用；`normal` 只有在「每個被排除的帳號都是因為週保留線」時才回 429 `reserve`；混有其他原因（冷卻、五小時不足、用光等）就回 429 `unavailable`，並帶 `retryAt`（最早可再試的時間）。

額度 agy 帳號用 `agy -p /usage` 查，claude 帳號用 `claude -p /usage` 查，快取 2 分鐘。claude 的 `/usage` 印的是已用百分比，閘道換算成剩餘＝100 減已用（最低 0）；輸出裡沒有 session 那一行時當作已用 0%（五小時剩餘 100%）。只有同供應商的帳號互相當備用，agy 與 claude 的額度各算各的；挑帳號遇到過期快取會重查，背景每 2 分鐘更新閒置帳號的額度，帳號忙（被借出或正在跑）時不查、沿用快取。

## 鎖

- 每個帳號一個主機鎖檔（設定的 `lockFile`），閘道用 `flock` 拿鎖。閘道代跑一次呼叫、查一次 `/usage`、借出期間，都真的持有這把鎖。主機上其他程序要用同一個帳號，也 `flock` 同一個檔，就不會跟閘道同時用；閘道掛掉時鎖自動放開。
- 鎖檔必須事先存在。
- **容器部署時，掛載放鎖檔的資料夾，不要只掛單一鎖檔。** 只掛檔案時，主機上的檔案被刪掉重建後，容器裡看到的還是舊檔，兩邊鎖的不是同一個檔，互斥會悄悄失效。
- 共用登入檔的注意：同一個帳號的登入檔如果被複製到其他地方（例如另一台機器、另一個 HOME），那些地方用的還是同一個帳號，**額度是共用的**，閘道看不到它們的用量，只能在下一次查 `/usage` 時間接發現。能的話，這些地方也要取得同一把鎖再用；做不到時，至少把它當成「該帳號的額度會憑空變少」來預期，並調高門檻留緩衝。同一帳號的 token 更新被兩邊同時做，也可能讓登入失效。

## MCP 與 --settings 查證

2026-11-30 在本機用真的 agy 查過，結論是 `--settings` 不能用來關閉 MCP。

- `agy --help` 說明 `--settings` 接受「settings.json 的鍵」（行內 JSON 或檔案路徑），而且只對該次工作階段有效。
- 本機 `~/.gemini/settings.json` 的 `mcpServers` 是空的，MCP 伺服器是用 `agy mcp add` 另外管理的。
- 試 `--settings '{"allowMcpServers":[]}'` 得到 `unknown setting "allowMcpServers"`，試 `--settings '{"mcpServers":[]}'` 得到 `unknown setting "mcpServers"`。agy 會檢查鍵名，找不到能關閉工具的鍵。
- 結論：`chat` 改用 `mcpOff` 清單，呼叫前執行 `agy mcp disable <名稱>`，呼叫後（用 `finally` 保證）執行 `agy mcp enable <名稱>`。這會改到該帳號的全域設定，所以呼叫端必須已持有該帳號的鎖。

## 帳號池（src/pool.mjs）

- 每個帳號一把主機上的鎖檔（設定的 `lockFile`），用 `flock` 拿。閘道代跑一次呼叫、查一次 `/usage`、借出期間都真的持有這把鎖；主機上其他程序（例如呼叫端自己的退回路徑）只要 `flock` 同一個檔，就不會跟閘道同時用這個帳號。閘道掛掉時鎖自動放開。
- 鎖檔必須事先存在，閘道不會自己建立；啟動時檢查每個鎖檔都在、`flock` 跑得起來，不符就拒絕啟動（錯誤只寫帳號名稱，例如 `lockfile_missing：帳號 a`、`flock_unavailable`、`lockfile_unreadable`）。用容器部署時，掛載**放鎖檔的資料夾**，不要只掛單一鎖檔：只掛檔案時，主機上的檔案被換掉（例如刪掉重建）後，容器裡看到的還是舊檔，兩邊鎖的不是同一個檔，互斥就悄悄失效。
- 持有鎖的 `flock` 程序被殺掉時，閘道會發現：借據記成 `lock_lost` 並從借出中拿掉，代跑中的那次結果標 `lockLost:true`。
- 代跑時照挑帳號規則的順序，先每個帳號不等地試一次；都拿不到就同時等所有候選帳號（自己借出去的不等），最先拿到的用，其餘取消。每次呼叫可帶 `waitSec`（預設 `lockWaitSec`，60 秒；需要快回的呼叫帶小一點）與 `signal`（AbortSignal）：等鎖時取消回 `aborted`，已在跑時取消會殺掉 agy 的整個程序群組。只有程序錯誤、逾時與撞額度上限會換帳號，每個帳號最多試一次；回應格式壞掉直接回 `bad_output`，模型名稱失效直接回 `bad_model`。
- 額度快取 2 分鐘；帳號被借出或正在跑時不查，沿用快取。撞額度上限時冷卻到 `/usage` 回報的重置時間（五小時與每週取較早、且晚於現在的那個），查不到就冷卻 1 小時；`/usage` 顯示五小時或每週剩 0% 時也冷卻到對應的重置時間。冷卻存在資料庫。
- 借出超過 `minutes`＋5 分鐘沒歸還就收回並放開鎖（每分鐘檢查一次）；收回後才到的歸還回 `reclaimed`。歸還時帶的 `ms` 記進借據。閘道重開時，沒過期的借據重新拿鎖接回，已過期或拿不到鎖的標成 `restart`。
- 管理頁改的門檻存在 settings 的 `thresholds` 鍵，蓋過設定檔的值。

### mcpOff

每個帳號的 `mcpOff` 是代跑文字呼叫前要暫時關掉的 MCP 伺服器名稱（沒寫就是空清單，不關任何伺服器）。範例檔裡的名稱只是示意，請換成該帳號實際用 `agy mcp list` 看到、文字呼叫時不該開著的伺服器。

關掉前會把名單寫進 `<dataDir>/mcp-<帳號名稱>.json`，呼叫結束 enable 回去後刪掉。閘道啟動時，若這個檔還在（上次在關掉之後、還原之前當掉），會在背景拿該帳號的鎖把它們 enable 回去；還原完之前不會把這個帳號交出去（`pool.ready` 在全部還原完後 resolve）。

## 管理頁（src/admin.mjs）

管理頁掛在同一個伺服器的 `/admin` 底下。頁面由伺服器組好，不用前端框架、不連外部資源、不跑任何腳本，所有值都做 HTML 跳脫。版面與另外兩個姊妹服務的管理頁同一套（左側欄、半透明卡片），主色是青綠色，圖示是「⇄」；手機寬度時側欄變成頂端可橫向捲動的導覽列，表格可橫向捲動。

| 頁面 | 內容 |
| --- | --- |
| 總覽 `/admin` | （每個帳號名稱旁標供應商 agy／claude）近 24 小時請求數、成功率、可用帳號數、借出中、啟用中的金鑰；每個帳號一張卡：五小時與每週剩餘額度條（依門檻變色）與重置時間、狀態（閒置、使用中、借出中與任務名、冷卻到何時、已停用、還原中）、近 24 小時請求、成功、失敗與成功率；各帳號每小時請求數的堆疊長條圖（SVG，滑鼠移上去看各帳號）；借出中清單；今天各金鑰用量 |
| 金鑰 `/admin/keys` | 發金鑰（名稱 1～60 字、類別、備註 0～200 字）、改名稱與備註、停用／啟用、刪除（按「刪除」後要再按「確定刪除」） |
| 帳號與門檻 `/admin/accounts` | 每個帳號名稱旁標供應商；停用／啟用帳號、改五小時與每週門檻 |
| 請求紀錄 `/admin/requests` | 最近 200 筆，提示與回應用 `<details>` 收合；金鑰有備註時滑鼠移到名稱上看得到 |
| 借出紀錄 `/admin/leases` | 最近 200 筆借出與歸還結果（正常歸還、回報失敗、逾時收回、鎖遺失） |

金鑰的備註存在 `api_keys.note`；舊資料庫啟動時會自動補上這個欄位。

### 設定管理員密碼

用 `src/hash-password.mjs` 從標準輸入讀密碼並印出雜湊，把輸出貼到設定檔的 `admin.passwordHash`：

```
read -rs PW; printf '%s' "$PW" | node src/hash-password.mjs
```

雜湊格式是 `scrypt$<salt base64>$<hash base64>`（N=16384、r=8、p=1、金鑰長度 64）。`admin.sessionSecret` 請填一段夠長的隨機字串（例如 `openssl rand -base64 32`）；沒填時任何人都登入不了。

### 安全與子路徑

- session cookie 為 HttpOnly、SameSite=Lax，內容是時間戳記、隨機 sid 加 HMAC-SHA256 簽章；`Path` 為 `<publicPrefix>/admin`。登入頁勾「記住我 30 天」就是 30 天，沒勾是 1 天。
- session 存在資料庫的 `admin_sessions` 表，只存 sid 的 SHA-256 與到期時間，不存明文；重啟閘道後仍然有效。簽章對、資料庫裡也有這筆且還沒到期才算登入。過期的列在登入時、啟動時與之後每小時清掉。
- 表單都帶 CSRF token（由 session 衍生），錯誤回 403。
- 同一個 IP 10 分鐘內登入失敗 10 次就回 429；全站 10 分鐘內失敗 100 次也一律回 429（最後防線），同時比對密碼的請求最多 4 個。計數在比對密碼之前就先記，並行猜密碼繞不過去。
- 用戶端 IP 預設是連線的對端位址；只有對端在設定檔 `trustedProxies`（預設 `["127.0.0.1","::1"]`）裡，才採用 `X-Real-IP`。放在 nginx 後面時，nginx 要設 `proxy_set_header X-Real-IP $remote_addr;`，否則所有人看起來是同一個 IP。
- 登出會刪掉資料庫裡那一筆，舊 cookie 立刻失效。要讓所有人登出，換掉 `admin.sessionSecret` 或清空 `admin_sessions` 表。
- `publicPrefix` 只接受 `/gateway` 這類格式（每段限英數與 `._~-`），不合法就拒絕啟動。
- 管理頁回應帶 `Cache-Control: no-store`、`X-Frame-Options: DENY` 與 Content-Security-Policy：`default-src 'none'`，樣式只放行頁面裡那一份 `<style>`（以 SHA-256 雜湊比對），不放行任何腳本，圖片只允許 `data:`（分頁圖示），表單只能送回同一個來源。所以頁面不用 `style` 屬性與 `onclick`，條狀圖與圖表都用 SVG 屬性畫。
- 新建的金鑰明文只在建立當下那一次回應顯示，之後列表只看得到前 8 個字元。
- 放在 nginx 的子路徑（例如 `/gateway/`，nginx 要把前綴去掉再轉給閘道）時，設定 `publicPrefix: "/gateway"`：所有連結、表單、轉址與 cookie 路徑都會帶這個前綴，且 cookie 加上 Secure（假設前面是 HTTPS）。
- 門檻改在管理頁後存進 settings，每次挑帳號都重新讀取，下一次呼叫就生效。

## 資安注意事項

- 請求紀錄含完整的提示與回應，等同私人資料：只在管理頁看得到，保留 `retentionDays`（預設 7 天）天後刪除，資料庫檔權限 600；公開的 API 回應與 console 都不放提示或回應內容。請把管理頁與資料夾當成私人資料處理，備份也一樣。
- 登入限流的全站上限（10 分鐘內 100 次失敗）可以被 10 個以上的 IP 湊滿，湊滿後連正確密碼也會暫時登不進去；重啟閘道會清掉計數。放在公開網路時，請在 nginx 或防火牆再加一層限制（例如 IP 白名單）。
- 閘道只能在 HTTPS 的反向代理後面對外；`publicPrefix` 有設時 cookie 會加 `Secure`。
- 金鑰明文只在建立當下顯示一次，遺失就停用重發。

## 授權

MIT，詳見 `LICENSE`。
