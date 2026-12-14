# GroupChat 设计文档（v2，已批准）

> 项目目录：`E:\GroupChat` · 开源到 GitHub · 目标：所有 agent 通用的群聊协作插件
> 批准记录：2026-11-09 经用户批准（含修订记录）

## 意图与目标

让本机任意多个 AI agent（OpenCode、Codex、DeepSeek Harness……）和人类在同一个群聊里对等发言、协作任务。中间层负责路由、名册、轮次与历史；表现形式为常驻终端面板。

**演进目标**：可分发的开源"插件"——v1 做通核心，v2 通过通用接入层让任何支持 MCP 的 agent 一行配置加入群聊。

## 非目标 / 反目标

- 非目标：网页 GUI（留二期）、跨机器网络群聊、多群管理、工作锁（文件冲突**用 git 解决**：规则头里提示成员小步提交）、localhost HTTP API 与 MCP server（移入 v2）
- 反目标：agent 无限互聊烧 token；用户被迫当人肉消息转发器

## 已拍板的决策

| 决策点 | 结论 |
|---|---|
| 自主协作轮次 | 每次人类广播开一轮，agent 互 @ **最多 5 轮**（`group.json` 的 `maxTurns` 可调），耗尽暂停等人发言 |
| OpenCode 成员会话 | hub 专门创建的独立会话，与用户私人会话隔离；用户可在任意窗口打开它看/插话 |
| 人类角色 | 算成员（面板里的 `you`，类型 `human`，少量必要协作参与）；agent 写 `@you` → 面板高亮提醒；用户的其他窗口不入群 |
| 消息归属 | hub 注入带 `metadata.groupchat` 标记；只有成员会话的回复才进群路由（成员专用会话 + metadata 双重判定） |
| 并发冲突 | v1 纯消息传递，git 兜底 |
| 技术栈 | Node + TypeScript + ink（与 codex/opencode/MCP 生态同栈） |
| 许可证 | MIT |

## 架构：核心与接入层分离（开源插件化的关键）

```
              ┌─────────────── groupchat（开源 npm 包）───────────────┐
              │                                                      │
  通用接入     │  ┌─ MCP server (stdio) ── 任何支持MCP的agent ─────┐  │
  (v2 主打)   │  │   工具: group_send / group_read / group_members │  │
              │  └─────────────────────────────────────────────┘  │
              │                                                      │
  深度适配     │  ┌─ OpenCode 适配器：SSE监听+prompt注入(metadata) │  │
  (自动捕获)   │  ├─ Codex 适配器：codex exec resume                │  │
              │  ├─ dsh 适配器：dsh headless --session-id          │  │
              │  └─────────────────────────────────────────────┘  │
              │            ▼ 统一内部接口（发消息/收回复/状态） ▼           │
              │  ┌─ hub 核心：名册 · 路由/寻址 · 5轮预算 · JSONL历史 ┐  │
              │  └─────────────────────────────────────────────┘  │
              │                      ▲                                 │
              │        TUI 面板（ink）：消息流·状态栏·输入框·命令      │
              └──────────────────────────────────────────────────┘
   进程形态：单进程（面板即 hub）
```

- **v1 路线**：核心 + OpenCode 适配器 + dsh 适配器 + 面板（Codex 适配器代码就绪、真机验证延后）
- **v2 路线**：MCP server 开放——任何 MCP-capable agent 配置一行即入群；localhost HTTP+token；"所有 agent 可用"的落地

## 消息语义（防失控核心）

1. 面板对所有人生广播显示一切
2. 人类发言：默认广播全体；`@codex ...` 定向
3. agent 发言：解析 `@名字` 只投递被 @ 的成员；无 @ 只上屏不投递
4. **轮次预算**：一条人类广播 = 开一个回合配额，agent 间互 @ 累计最多 5 轮，耗尽 → 面板提示"⏸ 轮次用完，等你发言"
5. 注入消息带群上下文头（信封）：最近 10 条历史 + 规则（你在群里；被 @ 才回应；回应开头写 @名字 点名；改文件小步提交用 git 协调）

## 成员名册与添加方式

`group.json`：`members: [{name, type: "opencode"|"codex"|"dsh"|"human", 接线配置}]`
- v1 添加 = 编辑配置 + 面板 `/reload`（v2 加 `/invite` 自动发现）
- OpenCode 成员首次自动建会话并记入名册；Codex/dsh 成员首次生成会话 ID 复用

## 面板命令（v1）

`/members` `/history [n]` `/status` `/reload` `/steer @x 文本`（打断插话）、`/help`、`@all` 广播

## 适配器命令（真机已验证）

| 成员 | 投递命令 | 会话续用 | 输出 |
|---|---|---|---|
| OpenCode | `POST /api/session/{sid}/prompt` `{text, delivery, metadata.groupchat}` | 原生会话 | SSE 事件流（`session.text.delta`/`execution.succeeded`） |
| DeepSeek Harness | `dsh headless --json [--session-id <sid>] --approval-policy never "<envelope>"` | `--session-id` | NDJSON 事件流 |
| Codex | `codex exec --json [resume <sid>] "<envelope>"` | `resume` 子命令 | NDJSON 事件流 |

- SSE/事件订阅：OpenCode `GET /api/event`（含 `session.text.delta`、`session.execution.succeeded`、`session.idle`）
- dsh 桌面版本地 API（`127.0.0.1:50458`，需 token）留作 v2 深度接入

## 人类参与

- 面板输入框打字即入群；`@all`/`@名字` 寻址
- 用户可在任意 OpenCode 窗口直接与成员会话对话（该会话为 hub 专用会话，其发言按设计计入群）；无 `@` 时视为**对该成员的单聊**——写入群历史但不回投任何成员（来源窗口已有原文，回投会让同一条消息出现两遍），显式 `@` 仍按正常寻址投递

## 里程碑

1. hub 核心（SSE 订阅 + prompt 注入(metadata) + 名册 + JSONL 历史 + 轮次计数）
2. TUI 面板（消息流 + 打字状态 + 输入框 + 命令）
3. DeepSeek Harness 适配器（真机）；Codex 适配器（fixture，真机延后）
4. 打磨：轮次规则、错误重连、命令补全
5. 开源化：README、LICENSE、npm 打包
6. v2：MCP server 通用接入 + localhost HTTP + DeepSeek 桌面 API 深度接入

## 修订记录

- **2026-11-09（批准时）**：加入适配器命令真机验证表（dsh headless / codex exec resume 均有 `--json` 与会话续用）
- **2026-11-09（批准后，用户决定）**：Codex 免费额度耗尽——Codex 适配器降级为 fixture 测试 + `[BLOCKED]` 标记，真机验证与冒烟均以 OpenCode + dsh + you 三方为准
