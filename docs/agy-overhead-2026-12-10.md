# agy／claude 每次呼叫的固定開銷量測（2026-12-10）

只量測，沒有改閘道設定、沒有部署。帳號 b（agy 1.5.27）、帳號 c（Claude Code 2.1.332），在 .11 主機上直接跑，執行前用 flock 鎖帳號。
「提示總量」＝ input_tokens ＋ cache_read（agy 的 input_tokens 不含快取命中部分；claude 另含 cache_creation）。

## agy 固定開銷的組成

- 預設 agent：內建工具定義（run_command、edit_file 等）＋預設提示段落＋18 個內建 skills 的名稱說明（swarm 系列等）＋環境資訊，合計約 1.6 萬 token。
- MCP 工具是延遲載入，開著 glitch-chrome、larch-story-studio 與關掉差不多（本次 15,991，主線關 MCP 時 15,988）。
- settings.json 沒有關工具或 skills 的鍵（官方 reference 全列過），`--settings` 只能用來暫時加 trustedWorkspaces。
- 能砍的方法是自訂 agent（Markdown，1.2.1 起支援 `excludeDefaultComponents: true`）：`tools` 只留 `finish`、不繼承 MCP 與個人自訂。
- `--json-schema` 靠內建的 `finish` 工具交結果；工具全關時模型找不到 finish，會空轉 4 輪且沒有 structured_output，所以要留 `finish`。

## 實測（模型 claude-sonnet-5-5-low，提示「只回一個字：好」，除非另註）

| # | 做法 | input | cache_read | 提示總量 | 輪數 | 結果 |
|---|------|------:|------:|------:|---:|------|
| r01 | 現行（預設 agent） | 6,887 | 9,104 | 15,991 | 1 | 好 |
| r06 | 自訂 agent，tools: []，不加 excludeDefaultComponents | 2,662 | 746 | 3,408 | 1 | 好 |
| r02 | 自訂 agent，tools: []＋excludeDefaultComponents | 1,047 | 0 | 1,047 | 1 | 好 |
| r07 | 同 r02 但 inheritCustomizations 用預設 | 276 | 771 | 1,047 | 1 | 好 |
| r05 | 自訂 agent，tools: [finish]＋excludeDefaultComponents（建議版） | 1,107 | 0 | 1,107 | 1 | 好 |
| r08 | 建議版，提示 1,469 字中文填充文字＋「用一句中文打招呼」 | 2,161 | 831 | 2,992 | 1 | 嗨，好久不見！最近過得好嗎？ |
| r09 | 現行＋--json-schema（一句中文＋心情） | 16,563 | 15,819 | 32,382 | 2 | structured_output 正常 |
| r03 | tools: []＋--json-schema | 1,405 | 3,961 | 5,366 | 4 | 失敗：沒有 finish 工具，無 structured_output |
| r04 | 建議版＋--json-schema | 1,185 | 0 | 1,185 | 1 | structured_output 正常 |

agy 共 9 次。

## claude（帳號 c）

| # | 做法 | input | cache_creation | cache_read | 提示總量 |
|---|------|---:|---:|---:|---:|
| c10 | 現行閘道參數（-p、--tools ""、--strict-mcp-config，沒有 --system-prompt） | 2 | 2,307 | 648 | 2,957 |
| c11 | 加 `--system-prompt "Answer the user directly." --disable-slash-commands` | 2 | 562 | 0 | 564 |

claude 共 2 次。--json-schema 搭配 --system-prompt 沒有實測。

## 建議版 agent 檔

```markdown
---
name: leanjson
description: Minimal chat agent with no tools.
tools: [finish]
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritMcp: false
inheritCustomizations: false
---

# System Prompt
Answer the user directly.
```

放在工作區 `<ws>/.agents/agents/leanjson.md`，agy 的工作目錄設成 `<ws>`，並加
`--settings '{"trustedWorkspaces":["<ws>"]}'`（只對這次生效，實測後帳號 settings.json 修改時間仍是 11-30）。
沒有信任時 `agy agents` 列不到這個 agent。
