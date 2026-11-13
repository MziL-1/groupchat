# 短设计：面板 `/model` 即时切模型 + `/help` 全量参考

日期：2026-11-13 ｜ 状态：已批准（2026-11-13 用户确认方案 A） ｜ 范围：小改动（短设计）

## Intent / 为什么

用户在群里按任务给成员换模型（场景：`@oc` 用 mimo v2.6 flash 完成任务）是核心工作流，
但当前模型在会话首投时从 `group.json` 钉死一次（`modelApplied`），运行中无任何切换途径；
`/help` 只有 6 行简表，@寻址规则、轮次预算、会话语义对新用户不可见。

## Goals

- **G1** 面板命令 `/model @x <providerID>/<modelID>`：同会话、按成员即时切换下一条投递所用模型。
  - oc：清 `modelApplied` → 下次投递走既有 `POST /session/{sid}/model` 重钉管线。
  - dsh：适配器生成 id-targeted config patch（`agent-default-model` 的 provider/model 覆盖）写临时文件，
    投递 argv 加 `--patch <file>`（dsh 每投递新进程 + `--session-id` 续会话 → 切换天然生效）。
  - codex：argv 透传 `-m/--model`（fixture 测试；真机仍 `[BLOCKED]`）。
- **G2** `/help` 打印全量参考：命令表（用法+例子）、群规则（@寻址 / 只有被 @ 收到 / 轮次预算与耗尽 / 信封=规则+近 N 条历史）、
  名册（名字、类型、当前模型、会话状态、工作目录）。
- **G3** `npm test` 全绿、`npm run build` 干净，现有 129 测试不回归。

## Non-goals

- 可视化界面（用户裁定 defer）。
- per-member 工作区 / 运行中切换工作区（T2 确认单工作区语义，不改）。
- 模型可用性列表拉取（切到不存在的模型由工具自身报错 → warn notice 上屏）。
- `/model` 选择的 `group.json` 持久化（运行时态，重启回配置文件值）。
- `/model` 回显入群 JSONL 历史（命令回显与 `/status` 同类，不入）。

## Constraints

- Node ESM（src/ 导入带 `.js`）、vitest、tsc 干净；`.superpowers/` 不入提交。
- `/model` 是面板命令：不计轮、不开轮、不投递；路由语义（只有被 @ 收到）不变。
- `GroupAdapter` 用可选能力扩展（`setModel?`），缺该能力的适配器回"该成员不支持运行时切模型"——不改既有三适配器的 start/stop/deliver 签名。
- 任何输出/提交不含密钥（patch 文件只含 provider/model）。

## Approaches（已拍板：A，用户 2026-11-13 确认）

| | 方案 | 取舍 |
|---|---|---|
| **A ✅** | 面板命令 `/model`，hub 分派到适配器能力 | 即时、按成员、不改配置文件；代价：新命令 + `GroupAdapter` 可选能力 + dsh 临时 patch 文件 |
| B | 改 `group.json` + `/reload` 自动重钉 | 每次切换要编辑文件，无"按成员当场切"语义 — 否决 |
| C | 不做功能，各自原生（oc 客户端手切 / 改 dsh 配置） | 无面板集成，指挥链断裂 — 否决 |

## 决定的细节

- **语法**：`/model @name provider/model`，在**首个** `/` 处切分 providerID/modelID（两者都非空），缺参回用法行，未知成员回`成员 x 不在名册`。
- **回显**：`已切换 x 的模型：provider/model（下一条投递生效）`。
- **生效语义**：只改状态，钉动作发生在该成员下一次投递（复用现有钉/重试管线；失败已有 warn-notice 语义）。
- **模型状态单一事实来源**：Hub 维护 `name → model` 映射（`/model` 时写入，`/reload` 按成员带回配置默认值），供 `/help`/名册展示；适配器执行实际切换。
- **dsh patch 生命周期**：写 `os.tmpdir()`（文件名含成员+pid），仅本次投递 argv 引用；不主动清理，tmp 目录自愈。
- **`/help` 结构**：三段——① 命令表（每条：用法、一句话说明、例子）② 群规则 ③ 名册（含当前模型与会话状态）。
- **`/reload` 与运行时模型的关系**：reload 后成员模型回配置默认（与"重启回配置值"一致）。

## 留给实现者的开放问题（小，自决）

1. dsh patch 的确切 YAML 结构 —— 用 `dsh --profile headless --dump-config-schema` 确认 `agent-default-model` 覆盖格式。
2. codex 的模型参数确切拼写（`codex exec --help` 本机可查，不耗额度）。
3. oc `setModel` 重钉失败的既有路径是否需要补一条测试（倾向补）。

## 交给实现者

按 TDD：命令解析红→绿 → hub 分派与模型映射 → oc 重钉 → dsh patch argv → codex argv（fixture）→ `/help` 渲染。
完成门槛：`npm test` 全绿 + `npm run build` 0 + 现有测试零回归。
