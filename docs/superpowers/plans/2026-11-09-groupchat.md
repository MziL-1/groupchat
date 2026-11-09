# GroupChat 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本机多 agent（OpenCode/Codex/DeepSeek Harness）与人类的对等群聊中转层，含终端面板，可开源为通用插件。

**Architecture:** 单进程 = hub（名册/路由/轮次/JSONL历史）+ ink 终端面板；适配器层把统一的 `deliver/onReply` 接口映射到各 harness（OpenCode 走 SSE+prompt 注入，Codex/dsh 走 `exec resume`/`headless --session-id` 子进程）。v1 不含 MCP server 与 localhost HTTP（均移入 v2）。

**Tech Stack:** Node ≥20 · TypeScript · ink · vitest · JSONL

**Spec:** `docs/specs/2026-11-09-groupchat-design.md`（已批准设计，含修订记录）

## Global Constraints

- 项目根：`E:\GroupChat`，git 仓库，MIT 许可证
- 默认轮次预算 `maxTurns: 5`（`group.json` 可调）；上下文头取最近 **10** 条历史
- 只有被 `@名字` 点名的成员才收到投递；agent 无 @ 的发言只上屏不投递
- 人类成员固定名 `you`，类型 `human`，只存在于面板；其他私人会话永不入群
- OpenCode 成员会话必须是 hub 专用会话（`POST /api/session` 创建/复用名册记录），注入必须带 `metadata.groupchat`
- OpenCode 投递默认 `delivery: "queue"`；`/steer` 用 `"steer"` + `/interrupt`
- CLI 适配器命令（固定）：Codex `codex exec --json [resume <sid>] "<envelope>"`；dsh `dsh headless --json --session-id <sid> --approval-policy never "<envelope>"`
- 所有测试用 vitest：`npm test`；构建 `npm run build`（tsc，无错误）
- **修订（用户决定）**：Codex 免费额度耗尽——Task 8 为 DeepSeek Harness 适配器（真机），Task 9 Codex 适配器标记 `[BLOCKED：等待额度恢复]` 用手写 fixture；Task 10 冒烟只测 OpenCode + dsh + you；`group.example.json` 中 codex 示例注释掉

## Review Focus

1. **SSE 断线后重复/丢消息** —— 期望：重连后不重复投递已处理消息。测试在 Task 6（消息 ID 幂等）。
2. **轮次预算边界** —— 期望：第 5 次投递成功、第 6 次被拒并提示；人类新消息重置。测试在 Task 4。
3. **同一条回复被双事件重复捕获**（`text.delta` 累积 + `execution.succeeded`）—— 期望：单条回复只路由一次。测试在 Task 6。
4. **子进程挂起**（codex/dsh 无输出）—— 期望：超时杀进程并向面板报错，hub 不死锁。测试在 Task 8/9。
5. **@ 解析歧义**（代码块里的 @、`@all`、名字前缀重叠如 `opencode` vs `opencode-b`）—— 期望：按名册精确匹配。测试在 Task 3。

---

### Task 1: 项目引导与配置加载

**Files:**
- Create: `package.json` `tsconfig.json` `vitest.config.ts` `.gitignore` `LICENSE` `README.md`(占位)
- Create: `src/types.ts` `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces: `type MemberType = "opencode" | "codex" | "dsh" | "human"`；`interface Member { name: string; type: MemberType; sessionId?: string }`；`interface GroupConfig { maxTurns: number; contextHistoryCount: number; members: Member[]; opencode: { baseUrl: string }; commands: { codex: string; dsh: string; dshArgs: string[] } }`；`loadConfig(path: string): GroupConfig`

- [ ] **Step 1:** 写 `package.json`（name 暂定 `groupchat-hub`，type module，bin `groupchat`→`dist/index.js`）、`tsconfig.json`、`vitest.config.ts`、`.gitignore`（node_modules dist）、MIT `LICENSE`（Copyright 2026）
- [ ] **Step 2:** 写失败测试：`loadConfig` 缺 `members` 抛错；缺省值 `maxTurns=5`、`contextHistoryCount=10`、`opencode.baseUrl="http://127.0.0.1:4096"`、`commands.codex="codex"`、`commands.dsh="E:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd"`、`commands.dshArgs=[]`；未知 `type` 抛错
- [ ] **Step 3:** 运行 `npm test` → FAIL（模块不存在）
- [ ] **Step 4:** 实现 `src/types.ts` + `src/config.ts`（JSON.parse + 校验 + 缺省合并）
- [ ] **Step 5:** `npm test` → PASS；commit `chore: bootstrap project + config loader`

### Task 2: JSONL 群历史

**Files:** Create: `src/history.ts` · Test: `test/history.test.ts`

**Interfaces:**
- Produces: `interface GroupMessage { id: string; ts: number; from: string; to: string[]; text: string; kind: "human" | "agent"; round: number | null }`；`class History { constructor(file: string); append(m: GroupMessage): void; last(n: number): GroupMessage[]; all(): GroupMessage[] }`

- [ ] **Step 1:** 失败测试：`append` 后 `last(2)` 返回最近 2 条按追加顺序；文件损坏行（非法 JSON）被跳过不抛错；`last(100)` 超过总数时返回全部
- [ ] **Step 2:** `npm test` → FAIL
- [ ] **Step 3:** 实现（`fs.appendFileSync`；读取时逐行 `JSON.parse` + try/catch）
- [ ] **Step 4:** `npm test` → PASS
- [ ] **Step 5:** commit `feat: jsonl group history`

### Task 3: @寻址与信封模板

**Files:** Create: `src/addressing.ts` · Test: `test/addressing.test.ts`

**Interfaces:**
- Produces: `parseMentions(text: string, roster: string[]): string[]`（先剔除代码块；`@all` 展开为全 roster；精确匹配、按名字长度降序避免前缀吞并）；`buildEnvelope(to: string, from: string, history: GroupMessage[], cfg: GroupConfig): string`

- [ ] **Step 1:** 失败测试，精确断言：
  - `"@codex 看下这个"` + roster `["codex","opencode-b"]` → `["codex"]`
  - 代码块内 ` ```\n@codex\n``` ` 不算提及
  - `"@opencode 稿"` 不匹配 `"opencode-b"`（前缀不算）
  - `@all` → 全员（除发送者自己）
  - envelope 含：`[GroupChat]`、发送者、规则三行（固定原文：`1. 你在多人 agent 群聊中，只有被点名（@你的名字）时才回应。` / `2. 回应开头写清你要 @谁；没人点名你就不必回复。` / `3. 需要改文件时小步提交，用 git 解决与他人的冲突。`）、最近 `min(10, history.length)` 条 `name: text`
- [ ] **Step 2:** FAIL → **Step 3:** 实现 → **Step 4:** PASS
- [ ] **Step 5:** commit `feat: mention parsing + envelope`

### Task 4: 轮次预算

**Files:** Create: `src/rounds.ts` · Test: `test/rounds.test.ts`

**Interfaces:**
- Produces: `class RoundBudget { constructor(maxTurns: number); openRound(): void; charge(): boolean; state(): { active: boolean; used: number; max: number } }`

- [ ] **Step 1:** 失败测试（max=5）：人类消息 `openRound()` 后 `charge()` 连续 5 次返回 true，第 6 次返回 false 且 `state().used===5`；耗尽后再 `openRound()` 重置 `used=0`；初始未 `openRound` 时 `charge()` 返回 false（无人类广播不开轮）
- [ ] **Step 2:** FAIL → **Step 3:** 实现 → **Step 4:** PASS
- [ ] **Step 5:** commit `feat: turn budget`

### Task 5: Hub 核心路由（假适配器闭环）

**Files:** Create: `src/adapters/adapter.ts` `src/hub.ts` · Test: `test/hub.test.ts`

**Interfaces:**
- Consumes: Task 2/3/4 全部签名
- Produces:
  - `interface GroupAdapter { start(): Promise<void>; stop(): Promise<void>; deliver(member: Member, envelope: string, mode: "queue" | "steer"): Promise<void>; onReply(cb: (memberName: string, text: string) => void): void }`
  - `class Hub { constructor(cfg: GroupConfig, adapters: Record<string, GroupAdapter>, history: History, budget: RoundBudget); readonly cfg: GroupConfig; readonly budget: RoundBudget; humanSay(text: string): void; agentReply(memberName: string, text: string): void; steer(text: string): void; reload(cfg: GroupConfig): void; notice: Array<{ level: "info" | "warn"; text: string }> }`
  - `humanSay` 开轮（`budget.openRound()`）并寻址投递；`steer` 只投递给被 @ 的成员（mode `"steer"`）、**不开新轮**；`reload` 换 cfg、为新增成员启适配器、为移除成员停适配器（适配器工厂由构造参数 `factory: (member: Member) => GroupAdapter | null` 提供）

- [ ] **Step 1:** 失败测试（`FakeAdapter` 记录 deliver 调用，测试内手动触发 `onReply`）：
  - `humanSay("@all 开工")` → 两个 agent 成员各收到 1 次 deliver，history 追加 1 条 human 消息
  - A 回复 `"@b 你先"` → 只投给 b；A 回复无 @ → 0 次投递但仍上屏 history
  - 连续 5 次被 @ 投递后第 6 次被拒，`notice` 出现 `"⏸ 轮次用完，等你发言"`；之后 `humanSay` 再开一轮恢复
  - `humanSay("不带@")` 默认广播全员
  - 名册含 `codex` 成员但未提供其适配器 → 构造时 `notice` 黄色警告、不抛错（Codex 降级约定）
- [ ] **Step 2:** FAIL → **Step 3:** 实现 `Hub`（路由：history.append → parseMentions → budget.charge → target adapter.deliver；耗尽走 notice）
- [ ] **Step 4:** `npm test` → PASS
- [ ] **Step 5:** commit `feat: hub routing core`

### Task 6: OpenCode 适配器

**Files:** Create: `src/adapters/opencode.ts` · Test: `test/opencode.test.ts`

**Interfaces:**
- Consumes: `GroupAdapter`
- Produces: `class OpenCodeAdapter implements GroupAdapter`，构造 `new OpenCodeAdapter(opts: { baseUrl: string; members: Member[]; fetchFn: typeof fetch; sse: (url: string, onEvent: (ev: {event: string; data: any}) => void, onError: () => void) => { close(): void }; onNotice: (t: string) => void })`；注入的 prompt 为 `{text: envelope, delivery: mode, metadata: {groupchat: true}}`

- [ ] **Step 1:** 失败测试（fake `sse`/`fetchFn`）：
  - `deliver` 调用 `POST {baseUrl}/api/session/{sid}/prompt`，body 含 `metadata.groupchat===true` 与 `delivery:"queue"`
  - fake SSE 推送成员会话的 `session.text.delta` ×3 + `session.execution.succeeded` → `onReply` 恰好触发 **1 次**、文本为拼接结果（防双捕获：succeeded 后清空累积缓冲）
  - 非名册会话的事件被忽略
  - sse 工厂模拟断开重连：同一条消息事件重放时因 `id` 已处理而不二次 `onReply`（维护 `Set<messageId>`）
  - `stop()` 关闭 sse 连接
- [ ] **Step 2:** FAIL → **Step 3:** 实现（SSE 手写 `fetch` 流解析即可，不引第三方）
- [ ] **Step 4:** PASS → **Step 5:** commit `feat: opencode adapter`

### Task 7: TUI 面板（ink）

**Files:** Create: `src/panel/app.tsx` `src/panel/messageList.tsx` `src/panel/statusBar.tsx` `src/panel/input.tsx` `src/panel/commands.ts` `src/index.ts` · Test: `test/panel.test.ts`

**Interfaces:**
- Consumes: `Hub.humanSay` / `Hub.steer` / `Hub.reload` / `Hub.notice` / `Hub.budget.state()` / `Hub.cfg.members`
- Produces: `runPanel(hub: Hub, configPath: string): void`；命令函数 `handleCommand(line: string, ctx: { hub: Hub; configPath: string; history: History }): string | null`（返回回显文本，null 表示非命令）
- 命令语义：`/steer @x 文本` → `hub.steer("@x 文本")`；`/reload` → `loadConfig(ctx.configPath)` + `hub.reload(cfg)` 回显 `"已重载 N 名成员"`；`/status` → `hub.budget.state()`

- [ ] **Step 1:** 失败测试（ink-testing-library）：渲染含消息流 + 状态栏 + `> `输入框；输入 `@codex hi` + 回车 → 调用 `hub.humanSay("@codex hi")`；`/members` 显示名册与类型；`/status` 显示 `RoundBudget.state()`；`/history 5` 输出最近 5 条；未知命令提示 `/help`；hub 的 `notice` 以 ⏸ 行出现
- [ ] **Step 2:** FAIL → **Step 3:** 实现组件（消息按 `kind` 着色：human=青、agent=绿、system=黄；状态栏显示轮次 `used/max`）
- [ ] **Step 4:** PASS；`npm run build` 通过
- [ ] **Step 5:** commit `feat: terminal panel`
- 手动验收：`node dist/index.js`（无 group.json 时用默认配置）面板可开、可打字、`/help` 正常

### Task 8: DeepSeek Harness 适配器（真机）

**Files:** Create: `src/adapters/cli.ts`（通用 spawn 封装）`src/adapters/dsh.ts` · Test: `test/dsh.test.ts` · Fixture: `test/fixtures/dsh-basic.ndjson`

**Interfaces:**
- Produces: `spawnCli(cmd: string, args: string[], opts: { timeoutMs: number; onLine: (l: string) => void }): Promise<{ code: number; timedOut: boolean }>`（超时 kill，`timedOut:true`）
- `class DshAdapter implements GroupAdapter`：命令模板 `dsh headless --json [--session-id <sid>] --approval-policy never "<envelope>"`（首条无 `--session-id`），`cfg.commands.dshArgs` 附加在 headless 之后；从事件流提取会话 ID 写回名册；输出行解析出最终 agent 消息触发 `onReply`

- [ ] **Step 1:** 真机 fixture spike：`& "E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" headless --json "reply with the word pong"` 捕获实际 NDJSON 格式存 `test/fixtures/dsh-basic.ndjson`（探查步骤；若登录态/网络失败，记录报错格式为 fixture 并在报告标注需真机重跑）
- [ ] **Step 2:** 失败测试（fake spawn 注入 fixture 行）：首次投递无 `--session-id` 且提取并保存会话 ID；二次投递参数含 `--session-id <sid>`；fixture 播完触发恰好 1 次 `onReply`；超时（timeoutMs=10）返回 `timedOut` 并触发 `onNotice` 报错、hub 不挂起
- [ ] **Step 3:** FAIL → **Step 4:** 实现 → **Step 5:** PASS；commit `feat: deepseek harness adapter`

### Task 9: Codex 适配器 `[BLOCKED：等待额度恢复]`

**Files:** Create: `src/adapters/codex.ts` · Test: `test/codex.test.ts` · Fixture: `test/fixtures/codex-basic.ndjson`（**手写**，基于公开的 `codex exec --json` 事件格式）

**Interfaces:**
- `class CodexAdapter implements GroupAdapter`：首条 `codex exec --json "<envelope>"`；后续 `codex exec --json resume <sid> "<envelope>"`；复用 Task 8 的 `spawnCli`

- [ ] **Step 1:** 手写 fixture（`session_id` 创建事件 + 最终 agent 消息事件）；跳过真机 spike，文件头注释 `// [BLOCKED] 真机格式待 codex 额度恢复后核对`
- [ ] **Step 2-5:** 标准 TDD 循环（fake spawn）：会话 ID 捕获、resume 参数、单次 onReply、超时保护；commit `feat: codex adapter (fixture-tested, pending live verification)`

### Task 10: 真机端到端冒烟（OpenCode + dsh + you）

**Files:** Create: `scripts/smoke.md` · Modify: `group.json`（真实成员配置：1 个 opencode + dsh + you，codex 注释掉）

- [ ] **Step 1:** 写冒烟清单：① 启动面板 ② `@all` 打招呼 → 两个 agent 成员各回一次且互 @ 不超过 5 轮 ③ `/steer @dsh 紧急` 打断验证 ④ 人为在 OpenCode 成员窗口插话 → 面板显示为 `you` 的群发言 ⑤ 耗尽轮次出 ⏸ 提示 ⑥ 重启后面板 `/history` 恢复
- [ ] **Step 2:** 逐项执行，记录结果；任何失败回修对应任务代码并补测试
- [ ] **Step 3:** commit `test: e2e smoke checklist`（结果附在 checklist 内）

### Task 11: 开源化

**Files:** Modify: `README.md` · Create: `group.example.json` `CHANGELOG.md`

- [ ] **Step 1:** README：一句话定位、架构图（设计文档版）、快速开始（npm i -g → 复制 example 配置 → `groupchat`）、成员类型表（opencode/dsh ✅ · codex ⏳额度恢复后）、MCP 通用接入=Roadmap、MIT
- [ ] **Step 2:** `npm pack` 产出 tarball 验证 bin 可执行；`npm test` + `npm run build` 全绿
- [ ] **Step 3:** commit `docs: open-source readiness`；打 tag `v0.1.0`（推送 GitHub 由用户确认后执行）
