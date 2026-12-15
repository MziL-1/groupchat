# GroupChat WebUI 设计文档

> 日期：2026-12-12 · 状态：v1 待实现
> 前置：[`2026-11-09-groupchat-design.md`](2026-11-09-groupchat-design.md)（hub/信封/轮次语义）

## 愿景与目标

把终端面板里的**全部操作**搬进浏览器，做成真正像群聊的界面：左边群聊列表、中间消息流、
底部输入框，`@` 点名、切群、拉窗口、换模型都是点一下，而不是记一串斜杠命令。

**终端面板不退役**——两者并存，共享同一个进程和同一份运行时状态。

## 范围与非范围

**v1（操作可视化）**

| 能力 | 对应现有命令 |
|---|---|
| 消息流 + 输入框 | 普通发言、`@name` 点名 |
| 群聊侧栏：列表 / 新建 / 切换 | `/rooms` `/new` `/switch` |
| 成员卡片：类型、模型、会话状态、轮次 | `/members` `/help` `/status` |
| 会话选择器（勾选窗口，不再手输序号） | `/sessions` `/add` |
| 模型切换、历史查看、重载配置 | `/model` `/history` `/reload` |

**v2（群聊质感）**：Markdown 渲染 agent 回复、`@` 自动补全、"正在输入…"、未读角标、
时间戳、消息气泡、按发送者分组。

**非范围**

- 不做多用户、账号体系、远程访问鉴权——服务只绑 `127.0.0.1`
- 不改持久化：仍沿用每群一个 JSONL
- 不做移动端断点适配（桌面浏览器优先）
- 不删除 TUI，也不让两者共享"当前群聊"状态（见下）

## 架构

单进程。`groupchat --web` 在起 ink 面板的同时起一个 `node:http` 服务；`--no-tui`
只起服务（后台/无终端场景）。

```
浏览器  React (public/app.js, esbuild 打包)
   │GET  /api/state /api/room/:id /api/sessions      拉取
   │  POST /api/room/:id/say  /api/room/:id/command发送
   │  GET  /api/events                                 SSE 推送
   ▼
src/web/server.ts  (node:http，零新运行时依赖)
   │  单个 100ms 轮询器：读各群 history + hub.notice，游标去重后广播
   ▼
RoomRuntime[]── Hub（零改动）── handleCommand（零改动）
```

### 四个关键决定

1. **命令层零改动**。`handleCommand(line, ctx)` 本就不碰渲染，返回
   `string | null | Promise<string>`。Web 后端给每个请求构造一个 `CommandContext`
   即可，所有斜杠命令免费复用，TUI 与 Web 的行为天然一致。

2. **"当前群聊"是每客户端的，不是全局的**。TUI 有 React state，每个浏览器标签页
各有一份。服务端不存全局 `activeId`——`POST /api/room/:id/command` 的响应体
   回带 `roomId`，`/switch`、`/new` 改了哪个群，客户端就照着切。否则开两个标签
   会互相抢当前群。

3. **SSE 广播所有群的增量，客户端按当前群过滤**。服务端只维护一份游标，
   不需要为每个 SSE 连接单独订阅；顺带给 v2 的未读角标铺好了路
   （客户端本来就能拿到别的群的新消息）。

4. **TUI 与 Web 共用 `RoomRuntime[]`**。任一端 `/new` 建的群，另一端 `/rooms`
   立刻可见；两端的适配器、轮次、历史文件是同一份。

### 一处必须先做的重构

`/new` 和 `/reload` 的运行时增删逻辑目前长在 `Root`（React 组件）里，Web 服务也要用。
把它抽到 `src/rooms.ts` 的 `reconcile(env, app)`，`PanelEnv` 一并从 `panel/app.tsx`
移到 `rooms.ts`（否则 `rooms → app → rooms` 成环）。`Root` 只保留它自己的
`activeId` 与重渲染。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` `/app.js` `/style.css` | 静态资源 |
| GET | `/api/state`| 全部群：`{id,name,members,messages}` |
| GET | `/api/room/:id` | 单群详情：成员（含模型/会话）、轮次、消息 |
| GET | `/api/sessions` | 会话选择器数据，同时写入共享缓存（供 `/new序号` 索引） |
| GET | `/api/events` | SSE：`{type:'rows'\|'notice'\|'rooms', roomId, …}` |
| POST | `/api/room/:id/say` | `{text}` → `hub.humanSay` |
| POST | `/api/room/:id/command` | `{line}` → `handleCommand`，回 `{echo,roomId}` |

`roomId` 放在路径里而不是请求体：它既是路由参数，也定义了该请求的
`CommandContext` 归属哪个群。

## 目录结构

```
public/
  index.html        静态壳，git跟踪
  style.css         git 跟踪
  app.js            esbuild 产物，git 忽略
src/web/
  server.ts         node:http + SSE +路由
  main.tsx          React 入口
  rooms.tsx         侧栏
  messageList.tsx消息流
  composer.tsx      输入框
  sessionPicker.tsx 会话选择器
scripts/build-web.mjs  esbuild 打包
```

`npm run build` = `tsc && npm run build:web`。`tsc`照常类型检查 `src/web/*`，
esbuild 负责打包成浏览器可跑的 `public/app.js`（该文件进 `.gitignore`）。

## 安全

- 默认绑 `127.0.0.1`，不加 `--host` 就不出本机
- 接口只返回渲染后的消息、成员名、会话标题——**不返回 `group.json`**，
  因此 `opencode.auth.password` 不会经网络暴露
- agent 回复在v1 按纯文本渲染（不解析 Markdown），天然无 XSS；
  v2 引入 Markdown 时必须同时决定转义策略

## 测试策略

- **服务端**：起真实 `node:http` 用 `fetch` 断言（不 mock），覆盖路由、
  SSE 增量、`/command` 的 `roomId` 回传、`reconcile` 的增删
- **前端**：组件保持薄，把行游标合并、侧栏选中态这类逻辑抽成纯函数单测；
  DOM渲染不引入 jsdom（避免再加两个 devDep），靠人工过一遍
- **回归**：现有213 条测试必须全绿——TUI 与 Web 共享核心，改坏一处两边都塌

## 里程碑

1. **M1 跑通**：server + 静态资源 + 消息流/输入框/侧栏切换
2. **M2操作可视化**：会话选择器、新建群聊、模型切换、历史、重载
3. **M3 群聊质感**（v2）：Markdown、`@` 补全、正在输入、未读角标、时间戳

## 修订记录

| 日期 | 变更 |
|---|---|
| 2026-12-12 | 初版：三档范围与四项架构决定经确认 |
