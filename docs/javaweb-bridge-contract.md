# Node 协同服务 ↔ JavaWeb 业务层：HTTP/SSE 接口与字段契约（一页纸）

> 分工产出：groupchat（按已确认的 `docs/thesis-proposal.md` 整理，不修改该文档）。
> 代码基线：`src/web/server.ts`、`src/web/events.ts`、`src/history.ts`、`src/types.ts`、`src/rounds.ts`、`src/memory.ts`。
> 标注约定：**「现有」**= 当前代码已实现、JavaWeb 可直接对接；**「扩展」**= 建议 W2/W3 在 Node 侧补的最小接口，目前尚未实现。

---

## 1｜部署与安全边界（现有）

- 启动：`node dist/index.js --no-tui --port 7311`；默认 `host = 127.0.0.1`，绑定非回环地址时**必须**提供 `GROUPCHAT_TOKEN`，否则拒绝启动（fail closed）。
- 认证：所有 `/api/*` 需 `Authorization: Bearer <token>`；SSE 用 `?token=<token>`（`EventSource` 不能设请求头）。静态页面开放且不携带任何凭据。
- 调用方向：**Vue 3 → Spring Boot → Node**。Node 的 token 只存 JavaWeb 后端，不下发浏览器；OpenCode 的 Basic 凭据也只留在 Node（`GET /api/models` 是代理，不透传凭据）。
- 职责切分：JavaWeb 拥有登录/RBAC、缺陷状态机、项目知识库主数据、统计与审计；Node 只做「房间隔离 + 多 Agent 协同治理」，不读业务库、不做权限裁决。
- **强隔离不变量**：`roomId` ↔ 一份 `group-history.<id>.jsonl` + 一份 `group-memory.<id>.jsonl` + 名册（`members`）；**一个 OpenCode `sessionId` 只属于一个房间**。JavaWeb 的 `project_id` / `personal_goal_id` 与 `roomId` 做 1:1 映射，建议 `proj-<projectId>`、`goal-<goalId>`（`roomId` 只允许 `[A-Za-z0-9_-]{1,64}`：它直接拼进历史/记忆文件名，冒号在 Windows 上非法），与内置 `default` 区分。

## 2｜现有 HTTP 接口（零改动对接）

| 方法 | 路径 | 请求体 | 响应 | 用途 |
|---|---|---|---|---|
| GET | `/api/state` | — | `{ rooms: RoomInfo[], initialRoomId: string }` | 房间列表与默认房间 |
| GET | `/api/room/:id` | — | `RoomDetail` | 房间快照：名册、消息全量、待答状态、轮次预算 |
| POST | `/api/room/:id/message` | `{ text: string, images?: ImageAttachment[] }` | `{ echo: string \| null, roomId: string }` | 说话或命令；`text` 以 `/` 开头走命令，否则 `humanSay` 进入房间并触发 Agent；图片按广播投递，不受 `@` 提及限制 |
| POST | `/api/room/:id/retract` | `{ id: string }` | `200 { ok: true }` / `404 { error }` | 撤回一条消息；历史留 `retracted: true`，从后续信封排除，并回滚当前轮次 |
| GET | `/api/sessions` | — | `SessionInfo[]` | OpenCode 会话列表（建房间/绑成员用） |
| GET | `/api/models` | — | `ModelRef[]` / `502 { error }` | OpenCode 模型列表（代理，下游不可用时返回 502，前端需容错） |
| GET | `/api/events?token=` | — | `text/event-stream`，每个 `data:` 为一个 `ServerEvent` | 实时事件流 |

**常用命令**（通过 `POST /api/room/:id/message` 的 `text` 下发，`echo` 返回执行结果文本）：
`/memory add <文本>` / `/memory search <关键词>` / `/memory list`（共享记忆 = 项目知识库投影）；
`/task <目标>` / `/task status` / `/task stop`（个人空间自主接力）；
`/answer @<成员> <答案>`（回答短问题并回投给该成员）；
`/interrupt @<成员>`、`/resume`（熔断手动复位）、`/model @<成员> <providerID/modelID>`、`/new <名> [会话序号…]`、`/reload`、`/rooms`。

**请求体约束**：HTTP body ≤ 1 MiB；`images` ≤ 8 张；`mimeType` 仅 `image/png|jpeg|gif|webp`；`data` 必须是 `data:image/<type>;base64,<base64>` 且与 `mimeType` 一致；图片总大小 ≤ 10 MiB；`name` 截断至 255 字符。目前仅 OpenCode 适配器接收图片，其他适配器会收到「未投递图片」的提示，JavaWeb 侧应给出同样说明。

## 3｜字段契约（与源码同构）

```ts
type MemberType = "opencode" | "codex" | "dsh" | "human";
interface Member { name: string; type: MemberType; sessionId?: string }
interface ModelRef { providerID: string; modelID: string }
type MemberStatusKind = "stuck" | "awaiting_answer" | "awaiting_reply" | "running" | "idle";
interface MemberStatus { kind: MemberStatusKind; detail: string } // 如 "45s 无进展" / "2m 前" / "已 1 轮"
interface RoomInfo { id: string; name: string; members: number; messages: number }
interface RoomDetail {
  id: string; name: string;
  members: Array<{
    name: string; type: MemberType;
    sessionId: string | null; sessionTitle: string | null;
    sessionDir: string | null; model: ModelRef | null;
  }>;
  pendingQuestion: string | null;                 // 非空 = 有成员在等你回答（成员名）
  memberStatuses: Record<string, MemberStatus>;   // 每个 agent 一个主状态，人类不出现
  budget: { active: boolean; used: number; max: number }; // 软阈值，超限只告警不拒投递
  messages: GroupMessage[];
}
interface ImageAttachment { name: string; mimeType: string; data: string } // data URL base64
interface GroupMessage {
  id: string; ts: number; from: string; to: string[]; text: string;
  images?: ImageAttachment[];
  kind: "human" | "agent";
  round: number | null;
  late?: boolean;      // 回答已离开的轮次：仅标记，保留在历史，不进后续信封
  retracted?: boolean; // 已撤回：历史占位保留，不进后续信封
}
interface Notice { level: "info" | "warn"; text: string }
type ServerEvent =
  | { type: "rows";    roomId: string; rows: GroupMessage[] }     // 新增消息增量
  | { type: "notice";  roomId: string; notices: Notice[] }        // 系统提示增量
  | { type: "retract"; roomId: string; id: string }               // 某条消息被撤回
  | { type: "status";  roomId: string; statuses: Record<string, MemberStatus> } // 仅状态变化时推送
  | { type: "rooms";   rooms: RoomInfo[] };                       // 房间/名册变化
```

`MemberStatus.kind` 优先级：`stuck` > `awaiting_answer` > `awaiting_reply` > `running` > `idle`；后端聚合时取最高优先级一个，前端按 `detail` 渲染成 `🔴 卡住 · 45s 无进展` 这类单行文案。

错误响应统一为 `{ "error": string }`（400 缺字段 / 404 未知房间或不可撤回 / 401 未授权 / 500 或 502 上游失败）。

## 4｜扩展接口（W2/W3 建议，已实现）

为免 JavaWeb 去读写 Node 的 `group.json` 文件，补两个房间级接口（已落地于 `src/web/server.ts`，带 Bearer token 校验）：

| 方法 | 路径 | 请求体 | 响应 | 说明 |
|---|---|---|---|---|
| POST | `/api/rooms` | `{ id, name, members: Member[], agentSessions?, maxTurns?, contextHistoryCount? }` | `201 RoomInfo` | 原子持久化 `group.json` + `reconcile` 生效；`agentSessions`（0–4，默认 0）让 Node 调 OpenCode `POST /api/session` 按需新建 `agent-1..N` 会话并钉 `opencode.model`，失败则回滚已建会话并返回 502；**先判 `id` 冲突（409）再建会话**，避免孤儿会话；`id`/成员类型/`agentSessions` 非法或与显式成员名冲突 → 400；`sessionId` 已被其他房间占用 → 409 |
| GET / PUT | `/api/room/:id/memory` | GET 无；PUT `{ notes: Array<{ text: string, from?: string }> }` | `MemoryNote[]`（`{ id, ts, from, text }`） | 把 JavaWeb MySQL 中的**项目知识库**投影为房间共享记忆（PUT 为全量替换，`from` 缺省用人类成员名/`you`，空 `text` → 400，未知房间 → 404）；现有 `addressing.ts` 会把 `Memory.render()` 自动附在每轮信封里，Agent 无需重复科普项目 |

> 若 W2 先不扩接口，也可由 JavaWeb 写 `group.json` 后调 `/reload`、用 `/memory add` 逐条投影；但并发下易丢失更新，仅作临时方案。

## 5｜业务流程 → 调用序列（对齐选题方案）

| 步骤 | JavaWeb 侧（业务权威） | Node 侧调用 |
|---|---|---|
| 0. 项目建档（一次性） | 存项目/版本/技术栈/模块与负责人清单到 MySQL 项目知识库 | 建 `proj-<id>` 房间（`POST /api/rooms`）；`PUT /api/room/:id/memory` 投影知识库；可选 `@分诊Agent 熟悉项目` |
| 1. 提缺陷 | 缺陷单 + 截图落库，状态「待分诊」 | `POST /api/room/:id/message { text: "@分诊Agent 缺陷 #<id> …", images }` |
| 2. 预分诊 + 一键裁决 | 负责人点「采纳 / 改派 / 改优先级 / 合并」，写 `待分诊 → 已分诊`；**最终裁决权只在 JavaWeb**，Agent 不能直接改状态机 | 订阅 SSE `rows` 取建议；信息不足时按 `pendingQuestion` 显示回答入口，用 `/answer @<成员> <答案>` 回投；裁决结果以普通 `@` 消息发回房间 |
| 3. 协作修复 | 开发认领、提交；`@` 提问与图片走房间 | `POST .../message`；误发用 `POST .../retract`（SSE `retract` 同步前端「已撤回」） |
| 4. 验收关单 | 负责人点「通过 / 打回」，写状态机与迭代统计 | 复查 Agent 的回归清单经 SSE `rows` 展示；统计只由 JavaWeb 汇总，不从聊天记录反推 |

**个人协作空间**：复用同一套接口，`roomId = goal-<id>`；用 `/task <目标>` 启动规划与自主接力、`/task stop`、`/interrupt @<成员>`、问答与图文输入；结果导出由 JavaWeb 从 `GET /api/room/:id` + SSE 增量汇总。没有审批链和角色分派，重点是任务拆解与结果收敛。

## 6｜可靠性与边界

- **SSE 重连**：事件流不带 `Last-Event-ID`；JavaWeb 重连后先 `GET /api/room/:id` 取快照，再按 `GroupMessage.id` 去重合并增量；断线期间以快照兜底，不依赖 `rows` 不丢帧。
- **治理机制对用户不可见**：`round` / `late` / `retracted` / 熔断 / 软轮次预算 / `[Rn]` 回显属于底层「协同治理」，只用于防刷屏、防答旧话题与冲突回滚，不进入业务操作步骤；`budget.used >= budget.max` 只是告警，不能做成硬门禁。
- **证据链**：`GroupMessage.id` + `roomId` + `ts` + `from` 可作为 JavaWeb 审计日志的协同侧外键；图片与撤回历史以 Node 的 JSONL 为准，业务侧只存引用与状态。
- **不引入 Playwright 依赖**（留 Roadmap）；测试继续走现有 HTTP/SSE 契约测试与 JUnit 侧契约测试。
