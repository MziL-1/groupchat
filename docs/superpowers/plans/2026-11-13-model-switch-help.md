# `/model` 运行时切模型 + `/help` 全量参考 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 面板命令 `/model @x provider/model` 按成员即时切换下一条投递所用模型（oc/dsh/codex 三适配器），`/help` 富化为"命令表 + 群规则 + 名册（含模型/会话/工作目录）"的全量参考。

**Architecture:** 模型状态单一事实来源在 Hub（`name → ModelRef` 映射：`/model` 写入、`/reload` 回配置默认），执行落在适配器的可选能力 `GroupAdapter.setModel?`——oc 清 `modelApplied` 走既有 `POST /session/{sid}/model` 重钉管线；dsh 生成 id-targeted `agent-default-model` YAML patch 写 `os.tmpdir()` 并给投递 argv 插 `--patch <file>`（dsh 每投递新进程 → 切换天然生效）；codex 给 argv 插 `-m <modelID>`。命令层只做解析与回显：不计轮、不开轮、不投递、不入 JSONL。

**Tech Stack:** Node ≥20 ESM（src/ 导入带 `.js`）· TypeScript · vitest · ink

**Spec:** `docs/superpowers/specs/2026-11-13-model-switch-help-design.md`（已批准，2026-11-13 用户确认方案 A）

## Global Constraints

- 项目根 `E:\GroupChat`；现有 **129** 测试零回归；`npm test` 全绿、`npm run build`（tsc）0 错误
- `/model` 只改状态与回显：不计轮、不开轮、不投递；回显不入群 JSONL（与 `/status` 同类）
- `/model` 选择不持久化到 `group.json`；`/reload` 后成员模型回配置默认（映射与适配器两处同步复位）
- 任何提交/输出不含密钥：patch 文件只含 provider/model 两个字符串；`group.json`（含服务口令，已 gitignore）永不 `git add`；`.superpowers/` 不入提交
- `GroupAdapter` 只加可选能力 `setModel?`——不改 start/stop/deliver 既有签名
- 回显文案精确值（spec 钉死，测试用全等/包含断言）：
  - 用法 `用法：/model @x provider/model`
  - 未知成员 `成员 ${name} 不在名册`
  - 无能力 `该成员不支持运行时切模型`
  - 成功 `已切换 ${name} 的模型：${provider}/${model}（下一条投递生效）`
- 中文注释、英文 conventional commits（`feat:` `fix:` `docs:`，沿用 git log 风格）

## Review Focus（每个失败模式钉到拥有它的任务）

1. **`/model` 误计轮 / 误入历史** —— 期望：命令只改状态与回显，`budget.state().used` 不变、history 条数不变。测试 → Task 2。
2. **dsh `--patch` 位置泄漏** —— 期望：`--patch <file>` 必须紧跟 profile 名 `headless`（它是 launcher 选项，文档示例 `dsh tui --patch ./extra.yml`；放在 `--json` 之后会漏进 app argv）。测试 → Task 4（args 精确断言 `args[0]==="headless"`、`args[1]==="--patch"`）。
3. **`/reload` 后映射与适配器不同步** —— 期望：reload 后 `modelOf` 显示与适配器实际钉用的模型同时回配置默认。测试 → Task 1（断言两处末态）。
4. **oc 重钉失败后新模型永不生效** —— 期望：`setModel` 必须清该会话的 `modelApplied`，下一条投递重 POST；首钉失败后 setModel 再投递用新模型。测试 → Task 3。
5. **`/help` 在"无配置模型 / 未建会话"成员上渲染出错或漏字段** —— 期望：`模型 默认 · 会话未建立` 正常渲染，human 行为 `名字 (human) · —`。测试 → Task 6。
6. **codex `-m` 携带 provider 前缀**（决策风险）—— 期望：argv 只含裸 `modelID`（codex `-m` 收模型 slug，provider 由 codex 自身 config 决定）；真机 `[BLOCKED]` 恢复后复验。测试 → Task 5（fixture 锁定）。

## 文件结构（不新建 src 文件）

| 文件 | 职责 |
|---|---|
| `src/types.ts` | 新增 `ModelRef`，`opencode.model` 改用它 |
| `src/adapters/adapter.ts` | `GroupAdapter` 加可选 `setModel?` |
| `src/hub.ts` | 模型映射（单一事实）+ `modelOf`/`setModel` 分派 + reload 复位 |
| `src/panel/commands.ts` | `/model` 解析回显；`renderHelp` 三段渲染 |
| `src/adapters/opencode.ts` | 可变 `model` + 清 `modelApplied` 重钉 |
| `src/adapters/dsh.ts` | patch 文件生成 + `--patch` argv |
| `src/adapters/codex.ts` | `-m <modelID>` argv |
| `test/{hub,panel,opencode,dsh,codex}.test.ts` | 各任务红绿测试 |
| `README.md` | 命令表补 `/model` 行（Task 6） |

### Task 1: Hub 模型映射与 setModel 分派

**Files:**
- Modify: `src/types.ts`（顶部加类型）、`src/adapters/adapter.ts`、`src/hub.ts`
- Test: `test/hub.test.ts`

**Interfaces:**
- Consumes: 既有 `Hub`（constructor / `adapters` / `reload` / `cfg`）、`test/hub.test.ts` 的 `FakeAdapter` 与 `cfg()` helper
- Produces（后续任务全部依赖这些精确签名）:
  - `types.ts`: `export interface ModelRef { providerID: string; modelID: string }`；`GroupConfig.opencode.model?: ModelRef`（结构兼容改型）
  - `adapter.ts`: `setModel?(member: Member, model: ModelRef | null): void` —— `null` = 回配置/工具默认；只改状态，下一条投递生效
  - `hub.ts`: `modelOf(name: string): ModelRef | null`；`setModel(name: string, model: ModelRef): boolean`（无成员 / 无适配器 / 适配器无 `setModel` → `false` 且不改映射）；私有 `defaultModelFor(cfg, member): ModelRef | null`（`member.type === "opencode" && cfg.opencode.model` → 该对象，否则 `null`）

- [ ] **Step 1:** 提交已批准 spec + 本计划：先把 `docs/superpowers/specs/2026-11-13-model-switch-help-design.md` 头部 `状态：待批准` 改为 `状态：已批准（2026-11-13 用户确认方案 A）`，然后 `git add docs/superpowers` → `git commit -m "docs: model switch and help reference plan"`（勿 add `group.json` / `.superpowers/`）

> 排序说明：spec“交给实现者”建议命令解析先行；本计划把 hub 分派提前为 Task 1，因为 `/model` 的成功/不支持两条路径需要 `Hub.setModel` 已存在才能红转绿——红绿周期与覆盖范围不变。
- [ ] **Step 2:** 写失败测试（`test/hub.test.ts` 新增 `class ModelCapableAdapter extends FakeAdapter`，带 `readonly modelCalls: Array<{ member: Member; model: ModelRef | null }>` 与记录式 `setModel`；cfg 复用既有 `cfg()` 后 spread 加 `opencode.model`）：
  1. `模型映射：构造时带回 opencode 配置默认，未配置成员为 null` —— 成员 a(opencode)/you(human)/codex(codex)，`opencode.model = {providerID:"deepseek", modelID:"deepseek-flash"}`；断言 `hub.modelOf("a")` toEqual 该对象，`hub.modelOf("you"|"codex"|"nobody")` 各为 `null`
  2. `setModel 分派到适配器并更新映射` —— 注册 `{a: capable}`；`hub.setModel("a", {providerID:"p2", modelID:"m2"})` → `true`，`modelCalls` 末项的 `member` 是名册对象 a、`model` toEqual 新值，`modelOf("a")` 更新为新值
  3. `setModel 对无能力适配器与人类成员返回 false 且映射不变` —— 注册普通 `FakeAdapter`（无 setModel 方法）的成员 → `false`；human 成员（无适配器）→ `false`；两者 `modelOf` 仍 `null`
  4. `reload 把映射与适配器一起回配置默认` —— a(opencode 带默认) 与 dsh 成员（带 capable 适配器）各 `setModel` 成运行时值 → `hub.reload(同结构 cfg)` → `modelOf("a")` 回配置默认、`modelOf("dsh成员")` 为 `null`；两适配器 `modelCalls` 末项分别为 `(member, 配置默认)`、`(member, null)`
- [ ] **Step 3:** `npm test` → FAIL（`hub.modelOf is not a function`）
- [ ] **Step 4:** 实现：types.ts 加 `ModelRef` 并改 `opencode.model` 类型；adapter.ts 加可选成员（中文 doc 注释：只改状态、下一条投递生效、null=回默认）；hub.ts 加 `private readonly models = new Map<string, ModelRef>()`（构造函数遍历 cfg 初始化 opencode 默认）、`modelOf`、`setModel`（先查成员与能力，成功才写映射）、`defaultModelFor`；`reload` 末尾两步——先 `models.clear()` 按新 cfg 重建，再遍历新 cfg 成员对带能力的适配器调 `adapter.setModel(member, defaultModelFor(...))`
- [ ] **Step 5:** `npm test` → PASS；`npm run build` → 0 错误
- [ ] **Step 6:** Commit `feat: hub runtime model map with setModel dispatch`

### Task 2: `/model` 面板命令

**Files:**
- Modify: `src/panel/commands.ts`（`handleCommand` switch）
- Test: `test/panel.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `Hub.setModel` / `Hub.modelOf` / `ModelRef`；既有 `CommandContext { hub, configPath, history }`
- Produces: `case "/model"`（后续 `/help` 渲染直接读 `ctx.hub.modelOf`，不新增导出）

- [ ] **Step 1:** 写失败测试（`test/panel.test.ts` 的 `describe("handleCommand")` 内；成功用例按既有先例自建局部 hub：`new Hub(localCfg, { oc: capableFake }, history, new RoundBudget(5))`）：
  1. `用法行的七种缺参形态` —— 对 [`/model`, `/model @oc`, `/model @oc deepseek`, `/model @oc /flash`, `/model @oc deepseek/`, `/model oc deepseek/flash`, `/model @oc deepseek/flash extra`] 逐个断言 `handleCommand(...)` 包含 `用法：/model @x provider/model`
  2. `未知成员回不在名册` —— `/model @nobody p/m` → 包含 `成员 nobody 不在名册`
  3. `人类成员回不支持` —— `/model @you p/m` → `该成员不支持运行时切模型`
  4. `成功回显、改状态、不计轮不入历史` —— capable hub：按 `test/hub.test.ts` Task 1 同款在本文件内最小定义一个带记录式 `setModel` 的 `GroupAdapter`（`panel.test.ts` 无既有 fake，勿跨测试文件 import），注册成员 `oc`(opencode)：echo **全等** `已切换 oc 的模型：deepseek/deepseek-flash（下一条投递生效）`；`history.all().length` 前后不变；`hub.budget.state().used === 0`；`hub.modelOf("oc")` toEqual `{providerID:"deepseek", modelID:"deepseek-flash"}`
- [ ] **Step 2:** `npm test` → FAIL（`/model` 落到 default 分支 → 未知命令）
- [ ] **Step 3:** 实现 `case "/model":`（在 `/steer` 之后、`default` 之前）：按 Global Constraints 的四条文案返回；解析规则——`arg` 按空白切 token，恰两段否则用法行；首段须匹配 `/^@(.+)$/` 否则用法行；次段在**首个** `/` 处切分，`i > 0 && i < len - 1`（两段非空）否则用法行；成员查 `ctx.hub.cfg.members`；`ctx.hub.setModel(name, { providerID, modelID })` 为 false 回不支持文案，true 回成功文案
- [ ] **Step 4:** `npm test` → PASS；`npm run build` → 0 错误
- [ ] **Step 5:** Commit `feat: /model panel command to switch a member's model`

### Task 3: oc 适配器运行时重钉（setModel）

**Files:**
- Modify: `src/adapters/opencode.ts`（字段声明 112 行附近 + 新方法）
- Test: `test/opencode.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `setModel?(member, model: ModelRef | null): void`；既有 `setup()` 测试基建（fake fetch 记 `calls`、fake SSE）、`prepare/applyModel/modelApplied` 管线
- Produces: `OpenCodeAdapter.setModel` 实现（Task 1 的 reload 复位依赖其 `null` 语义）

- [ ] **Step 1:** 写失败测试（沿用 `setup()`；`model` 需要构造时传入的场景按 `test/opencode.test.ts` 既有 pin 测试的构造方式扩 `SetupOpts` 加 `model?: ModelRef`）：
  1. `setModel 后下一条投递用新模型重钉` —— 构造带 model A，deliver 一次（钉 A 成功，`/model` POST 计 1）→ `adapter.setModel(member, B)` → 再 deliver → 第二次 `/model` POST body `JSON.parse` 后 `model` toEqual `{id: B.modelID, providerID: B.providerID}`，prompt POST 照常发生
  2. `setModel(null) 后不再重钉` —— 初钉成功后 `setModel(member, null)` → deliver → `/model` POST 计数不变，prompt POST 仍为 +1
  3. `首钉失败后 setModel 新模型 → 重试用新模型`（spec 开放问题 3，倾向补 → 补）—— respond 对首个 `/model` POST 返 500（deliver rejects，`modelApplied` 未置位）→ `setModel(member, B)` → respond 改 200 → deliver → POST body 用 B
  4. `无会话成员先 setModel 再投递：创建会话即钉新模型` —— member 无 `sessionId`、构造带 A：`setModel(member, B)` 后首次 deliver → 会话创建 POST 后的 `/model` POST body 是 B，全流程不出现 A
- [ ] **Step 2:** `npm test` → FAIL（编译期无 setModel 方法 → 运行时 TypeError）
- [ ] **Step 3:** 实现：字段改 `private model?: ModelRef;`（去掉 `readonly`，构造函数赋值不变）；新增
  ```ts
  setModel(member: Member, model: ModelRef | null): void {
    this.model = model ?? undefined;
    if (member.sessionId) this.modelApplied.delete(member.sessionId);
  }
  ```
  `applyModel`/`prepare`/`bootstrapSessions` 读取处不动（`this.model` 已是可变引用）
- [ ] **Step 4:** `npm test` → PASS；`npm run build` → 0 错误
- [ ] **Step 5:** Commit `feat: opencode adapter runtime model switch`

### Task 4: dsh 适配器 `--patch` 切换

**Files:**
- Modify: `src/adapters/dsh.ts`
- Test: `test/dsh.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `setModel?`；既有 `createFakeSpawn()`（记 `calls[i].args`）、fixture 回放模式（`emitStdout(NDJSON_LINES…)` + `emitClose(0)`）
- Produces: `DshAdapter.setModel` 写出的 patch 文件格式（YAML patch-list，单条 id-targeted）：
  ```yaml
  - id: agent-default-model
    config:
      provider: "<providerID>"
      model: "<modelID>"
  ```
  （标量用 `JSON.stringify` 输出双引号字符串——含转义且是合法 YAML；已用 `dsh --dump-config-schema` 确认 `agent-default-model` 的 config 必填 `provider`+`model` 两字符串、patch 语义为“非 insert 条目按 id 定位、config 整体替换”）

- [ ] **Step 1:** 写失败测试（`test/dsh.test.ts`，沿用 fake spawn + fixture 回复；临时 patch 文件测试末尾 `rmSync(path, {force:true})` 清理）：
  1. `setModel 写 id-targeted patch 到 tmpdir` —— `setModel({name:"oc-dsh",...}, {providerID:"deepseek-official", modelID:"deepseek-flash"})` → 新文件存在，`dirname === tmpdir()`，文件名含清洗后的成员名与 `.yml` 后缀；内容含 `- id: agent-default-model`、`JSON.stringify("deepseek-official")`、`JSON.stringify("deepseek-flash")`（即不含任何密钥字段）
  2. `切换后投递 argv 带 --patch 且紧跟 headless` —— 断言 `calls[0].args[0] === "headless"`、`args[1] === "--patch"`、`args[2]` 是 Step 1 同款 tmp 路径（`endsWith(".yml")`），数组含 `--json` 与末尾 `-`，`--json` 出现在 `--patch` 之后
  3. `未切换时 argv 无 --patch` —— 直接 deliver：`args[0]==="headless"` 且数组不含 `"--patch"`（回归既有顺序）
  4. `setModel(null) 回默认 → argv 不再带 --patch` —— 切换→验证有→`setModel(member, null)`→再 deliver→无
- [ ] **Step 2:** `npm test` → FAIL
- [ ] **Step 3:** 实现：顶部 `import { writeFileSync } from "node:fs"`、`import { tmpdir } from "node:os"`、`import { join } from "node:path"`、`import type { Member, ModelRef } from "../types.js"`；模块级 `let patchSeq = 0;`；字段 `private patchPath?: string;`；`setModel` —— `model` 为 `null` 时清 `patchPath` 返回，否则 `safe = member.name.replace(/[^A-Za-z0-9_-]/g, "_")`，路径 `join(tmpdir(), `groupchat-${safe}-${process.pid}-${++patchSeq}.yml`)`，按 Interfaces 块的 YAML 三行结构 `writeFileSync` 后存 `patchPath`；`deliver` 首两行改为
  ```ts
  const args = ["headless"];
  if (this.patchPath) args.push("--patch", this.patchPath);
  args.push(...this.dshArgs, "--json");
  ```
  （其余 `--session-id` / `--approval-policy` / `-` 顺序不动）
- [ ] **Step 4:** `npm test` → PASS；`npm run build` → 0 错误
- [ ] **Step 5:** 真机零额度验证（手动，`--dump-config` 打印即退、不耗 token）：用 Node 写一个含 Step 1 内容的临时文件，运行
  `& "E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" headless --patch <file> --dump-config`
  → Expected: 输出的 composed tree 中 `agent-default-model` 的 `provider` 为 patch 值；若报“unknown option / unknown target”则回查 Step 3 的位置与条目结构后修正（本步失败不得提交）
- [ ] **Step 6:** Commit `feat: dsh model switch via config patch overlay`

### Task 5: codex 适配器 `-m` 切换（fixture，真机仍 `[BLOCKED]`）
> 真机 BLOCKED 诊断更新（2026-11-21）：非额度问题——`codex exec` 卡死的真因是登录 token 刷新返回 403 `unsupported_country_region_territory`（地区限制，日志证据：`codex_login::auth::manager: Failed to refresh token`），本机代理 `127.0.0.1:7897` 未运行。复验前置条件：启动代理并设 `HTTPS_PROXY`，或改用不受限网络；fixture 锁定的 `-m` 裸 modelID 语义待此时复验。
> **真机复验通过（2026-11-21，代理 `HTTPS_PROXY=http://127.0.0.1:7897`）**：① `-m gpt-5.6-terra`（配置默认）EXIT=0 回复正常；② `-m gpt-5.6-luna`（非默认）EXIT=0 且日志明确 `model: gpt-5.6-luna` —— Review Focus #6 的「裸 modelID、无 provider 前缀、真能切换」全部坐实。注意：fixture 测试数据 `gpt-5-codex` 对本 ChatGPT 账号返回 400 `model_not_found`（仅影响该 slug，argv 形状由 fixture 锁定不受影响）；本账号可用 slug：`gpt-5.6-terra` / `gpt-5.6-luna` / `gpt-reserve`。`[BLOCKED]` 状态解除。

**Files:**
- Modify: `src/adapters/codex.ts`
- Test: `test/codex.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `setModel?`；既有 `createFakeSpawn()` argv 记录与 fixture 回放
- Produces: `CodexAdapter.setModel` —— 只存 **裸 `modelID`**（决策：本机 `codex exec --help` 与 `codex exec resume --help` 均确认 `-m, --model <MODEL>`“Model the agent should use”，codex 的模型引用是裸 slug（如 `gpt-5-codex`），provider 由 codex 自身 `config.toml` 决定，故丢弃 provider 段；真机恢复后复验，若需全串透传是一行改动）

- [ ] **Step 1:** 写失败测试（`test/codex.test.ts`，fake spawn）：
  1. `未切换时 argv 无 -m`（回归）—— 新建 adapter deliver → `calls[0].args` 不含 `"-m"`，且与既有断言（`["exec","--json","-"]` / resume 形态）保持全等
  2. `setModel 后 argv 带 -m <modelID> 且不含 provider 前缀` —— `setModel(member, {providerID:"openai", modelID:"gpt-5-codex"})`：
     - 无会话：`args` 全等 `["exec", "--json", "-m", "gpt-5-codex", "-"]`
     - 有 `sessionId`（首轮已回写）：`args` 全等 `["exec", "--json", "resume", sid, "-m", "gpt-5-codex", "-"]`
     - `args.join(" ")` 不含 `openai/`
  3. `setModel(null) → argv 不再带 -m` —— 切换→验证有→null→再 deliver→无
- [ ] **Step 2:** `npm test` → FAIL
- [ ] **Step 3:** 实现：字段 `private modelId?: string;`；`setModel(_member: Member, model: ModelRef | null): void { this.modelId = model?.modelID; }`（带中文注释说明 provider 段弃用的决策与出处）；`deliver` 在 `resume` 推入之后、`"-"` 之前插入 `if (this.modelId) args.push("-m", this.modelId);`；顶部补 `import type { Member, ModelRef } from "../types.js"`（Member 已有则只加 ModelRef）
- [ ] **Step 4:** `npm test` → PASS；`npm run build` → 0 错误
- [ ] **Step 5:** Commit `feat: codex model switch via -m flag`

### Task 6: `/help` 全量参考 + README 命令表

**Files:**
- Modify: `src/panel/commands.ts`（`HELP` 常量 → `renderHelp` 函数）、`README.md:122` 命令表
- Test: `test/panel.test.ts`

**Interfaces:**
- Consumes: `Hub.modelOf`（Task 1）、`ctx.hub.cfg.members / contextHistoryCount`
- Produces: `function renderHelp(ctx: CommandContext): string`（模块内私有，`case "/help"` 返回它的结果）

- [ ] **Step 1:** 写失败测试（`test/panel.test.ts`；既有 `lists every command in /help` 测试必须继续通过——新文案保留 `/status`、`/members`、`/history [n]`、`/reload`、`/steer @x 文本` 全部子串，勿改它）：
  1. `命令表含 /model 用法与例子` —— `/help` 输出包含 `/model @x provider/model` 与 `例：/model @oc deepseek/deepseek-flash`
  2. `群规则段` —— 包含 `群规则`、`只有被 @ 的成员收到`、`轮次用完`、`信封 = 群规则 + 最近 10 条历史`（10 = 测试 cfg 的 `contextHistoryCount`）
  3. `名册段渲染模型/会话/工作目录` —— 局部 hub（成员 `oc`(opencode) 带 `sessionId`、cfg 带 `opencode.model`；`you`(human)；`dsh`(dsh) 无 `sessionId` 无配置模型）：包含 `名册 3 人 · 工作目录 ` + `process.cwd()`、行 `oc (opencode) · 模型 deepseek/deepseek-flash · 会话已建立`、`you (human) · —`、`dsh (dsh) · 模型 默认 · 会话未建立`
  4. `运行时切换后 /help 显示新模型` —— capable hub（本文件内最小定义带记录式 `setModel` 的 fake，同 Task 2 Step 1 的做法）上 `/model @oc p2/m2` 后 `/help` 该行显示 `模型 p2/m2`（映射单一事实的端到端钉）
- [ ] **Step 2:** `npm test` → FAIL
- [ ] **Step 3:** 实现 `renderHelp(ctx)` 三段（行格式按 Step 1 断言字面量钉死）：
  - ① `可用命令：` + 七行表——每行 `/name 用途`（勘误 2026-11-16：原稿误写前导空格 ` /name`——旧 `HELP` 行如 `/help 帮助` 无前导空格、无断言钉定，评审 Minor #1 据此闭环，实现无需改动），`/model` 行尾带例子；`/reload` 行说明含 `运行时模型回配置默认`
  - ② `群规则：` + 三行——不带 @ 广播/带 @ 只达被 @ 成员；你每说一句开一轮、被 @ 回复耗 1 轮、耗尽显示 ⏸（保留 `轮次用完` 子串）；`信封 = 群规则 + 最近 ${ctx.hub.cfg.contextHistoryCount} 条历史`
  - ③ `名册 ${members.length} 人 · 工作目录 ${process.cwd()}：` + 每成员一行：适配器类型 → `${name} (${type}) · 模型 ${modelOf ? providerID+"/"+modelID : "默认"} · ${sessionId ? "会话已建立" : "会话未建立"}`（勘误 2026-11-16：原稿 `会话 ${…}` 带空格与 Step 1 断言字面量 `会话已建立` 矛盾——按"测试字面量为准"取无空格，实现已如此）；`human` → `${name} (human) · —`
  - `case "/help": return renderHelp(ctx);`，删除 `HELP` 常量
  - README 命令表在 `/steer` 行前插 `| `/model @x provider/model` | switch the member's model for its next delivery (runtime only) |`，`/help` 行改为 `full reference: commands, group rules, roster`
- [ ] **Step 4:** `npm test` → PASS；`npm run build` → 0 错误
- [ ] **Step 5:** Commit `feat: full /help reference with roster model and session status`

### Task 7: 终验

**Files:** 无新改动（门禁 + 冒烟记录）

- [ ] **Step 1:** `npm test` → 全绿（现有 129 + 本计划新增测试全部通过，零回归）；`npm run build` → 0 错误
- [ ] **Step 2:** `git status --short` → 仅本次任务集文件；确认 `group.json`、`.superpowers/` 不在 staged（`git diff --cached --name-only` 不含它们）
- [ ] **Step 3:** 可选手动冒烟（需 oc 服务在跑）：`cd E:\GroupChat; npm run build; node dist/index.js` → 面板输入 `/help` 见三段；`/model @oc deepseek/deepseek-flash` 见成功回显、`/status` 仍 `0/N · 未开始`；下一条 `@oc …` 投递走新模型；`/reload` 后 `/help` 回配置默认
- [ ] **Step 4:** 汇报：新增测试数、任务提交列表（`git log --oneline`）、Review Focus 六项逐条对应测试名





