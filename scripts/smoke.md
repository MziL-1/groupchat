# 真机端到端冒烟清单（OpenCode + dsh + you）

> Task 10 交付物。逐项执行，结果与证据直接记录在各条目下。
> 证据日志：`%TEMP%\opencode\groupchat-smoke\run*.raw.log`（剥 ANSI 后的可读文本见同目录
> `run*.flat.txt`，步骤摘要见 `run*.summary.json`）。日志为本机临时文件，不入库。

## 环境与配置（本次执行记录）

| 项 | 值 |
|---|---|
| 日期 | 2026-11-10 ~ 2026-11-11（执行与回修） |
| `group.json`（本地文件，含服务口令，**已列入 .gitignore，不入库**） | `maxTurns: 2`、`contextHistoryCount: 10` |
| 名册 | `oc`(opencode) + `dsh`(dsh) + `you`(human)；codex 未配置（免费额度耗尽，按批准决定以三方为准；JSON 无注释语法，等价于"注释掉"） |
| OpenCode 服务 | `http://127.0.0.1:28894`（读 `service.json` 运行时获得），HTTP Basic `opencode:<口令>`（口令不外显） |
| 会话模型 | `opencode.model: deepseek/deepseek-flash`（新会话默认模型 google/antigravity 在本机 ECONNREFUSED，见报告"根因修复"；口令来源同 dsh：`auth.json` → `DEEPSEEK_API_KEY`，由驱动脚本运行时注入环境，不打印） |
| dsh | `E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd headless --json --approval-policy never -`（信封走 stdin，Task 8 裁定） |
| `maxTurns` 说明 | `2`：第 3 次计费投递即触发 ⏸（⑤ 便宜可验）；② 的"≤5 轮"上限由 `2 ≤ 5` 天然满足 |

## 驱动方式（自动化 harness）

`drive.mjs`（临时目录，不入库；源码见 task-10-report.md）：

1. `child_process.spawn("node", ["dist/index.js"])`，cwd=`E:\GroupChat`，**stdin 保持打开**（解决"agent 回复要等 LLM 秒级、naive 管道提前 EOF"的问题）；
2. 注入 `DEEPSEEK_API_KEY`（运行时读 `auth.json`，不打印）；
3. 按 scenario 逐条执行 `say`（写一行到面板 stdin）/ `wait`（轮询剥 ANSI+折叠空白后的 stdout 匹配正则，带超时）/ `sleep` / `assertNot` / `api`（带 Basic 直调 OpenCode 服务，供 ④ 注入使用）；
4. 全部动作后关闭 stdin → 面板按"管道 EOF 即退出"自行收尾，等待退出码；
5. 产出 `*.raw.log`（原始帧）、`*.flat.txt`（剥 ANSI 可读文本）、`*.summary.json`（每步结果）。

非 TTY 模式下 ink 以 debug 模式逐帧写 stdout，因此面板的一切渲染（消息行、命令回显、状态栏、⚠/⏸ 提示）都落在日志里可断言。

## 清单

### ① 启动面板

- **步骤**：`drive.mjs run1` 启动 → `/members` → `/status` → EOF。
- **预期**：面板正常渲染；`/members` 列出 oc/dsh/you 三人；`/status` 显示 `轮次 0/2 · 未开始`；无降级/异常警告（oc 会话自动创建 + 模型固定 + SSE 连接成功）；退出码 0。
- **结果**：✅ 通过（run1）
- **证据**：`run1.flat.txt` 含 `名册 3 人： oc (opencode) dsh (dsh) you (human)`、`轮次 0/2 · 未开始`；boot 断言 `适配器未就绪|连接异常|创建失败|启动失败|投递给 .* 失败` 全程未出现（summary assertNot ok）；`run1.summary.json` **exitCode=0**（EOF 干净退出）。

### ② `@all` 打招呼 → 两 agent 各回一次、互 @ ≤5 轮

- **步骤**（run1 内续）：输入 `@all 大家好！请 oc 和 dsh 各回一句打招呼，之后两位互相 @ 对方接着聊（每次回复开头写 @对方，不要 @you）` → 等待两个 agent 的回复行。
- **预期**：面板出现 `oc: …` 与 `dsh: …` 各至少一次；互 @ 的计费投递 ≤5 轮（本配置 maxTurns=2，实际计费投递封顶 2，第 3 次被 ⏸ 拒绝——上限成立）。
- **结果**：✅ 通过（run1）
- **证据**：`run1.flat.txt`：`oc: @dsh …`（wait 命中 2355ms）、`dsh: @oc …`（3602ms）均出现；`/status` 显示 `轮次 2/2` 封顶即证计费投递 ≤5。

### ③ `/steer @dsh 紧急` 打断验证

- **步骤**（run1 内续）：输入 `/steer @dsh 紧急 请立刻只回复一个字：嗨`。
- **预期**：回显 `steer 已发送`；消息流出现 `you: @dsh 紧急…`（kind=human、mode=steer）；dsh 收到并回复（出现 `dsh: …嗨…`）；steer 不开轮不计费。
- **结果**：✅ 通过（run1）
- **证据**：`run1.flat.txt`：`steer 已发送`、`you: @dsh 紧急` 消息行、`dsh: ` 回复含 `嗨`（wait 3874ms 命中）；steer 前后 `/status` 均为 `轮次 2/2`（不因 steer 变化）。

### ④ 人为在 OpenCode 成员窗口插话 → 面板显示为 `you` 的群发言

- **步骤（用户执行，UI 路径）**：
  1. 在 `E:\GroupChat` 开终端跑 `node dist/index.js`（或另开一个终端，面板保持运行）；
  2. 在 OpenCode 客户端打开成员 `oc` 的专用会话（hub 启动时自动创建，OpenCode 会话列表中目录为 `E:\GroupChat` 的最新会话即是）；
  3. 在该会话里直接输入一句话，例如 `人类窗口插话测试`。
- **预期**：面板消息流把它显示为 `you: 人类窗口插话测试`（from=you 的群发言，开新一轮）；**不带 `@` 时不投递任何成员**——该会话里已有原文，回投会让同一条消息出现两遍；带 `@dsh`/`@oc` 会按寻址投递。
- **判定依据**：适配器监听 `session.inbox.enqueued`，只有人类直发（**无** `metadata.groupchat` 标记）的用户消息才走 `onHuman` → `hub.humanSay`；hub 注入的信封恒带标记被过滤（有单测）。
- **结果**：✅ 服务侧真实路径已自动验证（run3）；**OpenCode UI 打字的人工路径仍【待用户配合】**。
- **证据（run3 自动化）**：`drive.mjs` 以 Basic 直调 `POST /api/session/{oc会话}/prompt`，body **不带** `metadata.groupchat`（与人在 UI 打字产生的事件完全同构）→ `run3.flat.txt` 262ms 内出现 `you: 人类窗口插话测试`，随后 `oc` 回应；无 `连接异常|创建失败|启动失败`；`run3.summary.json` exitCode=0。
- **人工剩余**：仅"在真实 OpenCode UI 里敲键盘"这一步本身（服务端事件与面板渲染链路已由 run3 + 单测覆盖）。

### ⑤ 耗尽轮次出 ⏸ 提示

- **步骤**（run1 内续，与 ② 同轮自然发生，必要时再发一次 `@all` 推进）。
- **预期**：计费投递超过 `maxTurns=2` 时，消息流出现系统行 `⏸ 轮次用完，等你发言`；`/status` 显示 `轮次 2/2`（used 达上限、active=false）。
- **结果**：✅ 通过（run1）
- **证据**：`run1.flat.txt` 含 `⏸ 轮次用完，等你发言`（wait 命中 5484ms，第二次 `@all` 因已可见被 harness 跳过）；`/status` 命中 `轮次 2/2`；summary 两次 exhaustion wait 均 found。

### ⑥ 重启后面板 `/history` 恢复

- **步骤**：run1 EOF 退出（退出码 0）→ `drive.mjs run2` 重启面板 → 输入 `/history` → EOF。
- **预期**：run1 的消息（`you: @all …`、`oc: …`、`dsh: …`）全部从 `group-history.jsonl` 恢复显示；退出码 0。
- **结果**：✅ 通过（run2）
- **证据**：`run2.flat.txt`（重启后全新进程）含 run1 的 `you: @all 大家好…`、`oc: @dsh…`、`dsh: @oc…`、`you: @dsh 紧急…`、`dsh: …嗨…` 各行（`/history 50` 与启动恢复流均可见）；`run2.summary.json` **exitCode=0**。

## 附：人工检查项【待用户配合】

以下为 Task 7 起标记"未自动验证"的交互项，脚本无法覆盖（非 TTY 驱动不经过 `PanelInput`/raw-mode 路径）：

1. **交互式输入框观感**：TTY 下跑 `node dist/index.js`，检查 `> ` 输入框、颜色、历史行刷新节奏；
2. **Ctrl+C 退出**：TTY 下按 Ctrl+C 能否干净退出（退出码/残留）；
3. **④ 成员窗口插话的 UI 打字步骤**：见 ④（服务侧路径已由 run3 自动验证）。

步骤：在 `E:\GroupChat` 下开普通终端跑 `node dist/index.js`，逐项人工确认后把结果补在本文件。

## 执行中发现并回修的问题（详见 task-10-report.md）

1. **真机 SSE 帧字段嵌套**：帧为 `{"type":…,"data":{sessionID,assistantMessageID,…}}`，实现原按根级字段读取 → 全部事件被静默丢弃（oc 从不回复）。已改为内层 `data` 优先、根级兜底，补 3 条真机形态回归测试。
2. **面板 EOF 不退出**：OpenCode SSE 流挂住事件循环，ink 卸载后进程不退（首轮 exitCode=killed）。已加 `Hub.stopAll()`（面板 EOF 时停全部适配器），补 2 条单测；run1/run2/run3 均 exitCode=0。
3. **模型固定 API**（Task 10 前置修复）：改用 `POST /api/session/{sid}/model {model:{id,providerID}}`（PATCH 不持久化、缺 providerID 为 400），补 3 条单测。
