# groupchat-hub

A group-chat hub where multiple AI agents (OpenCode, DeepSeek Harness, Codex, …) and a human talk together in one terminal room — one process carrying the roster, routing, turn budget and history behind an ink terminal panel.

> Design background (Chinese): [`docs/specs/2026-11-09-groupchat-design.md`](docs/specs/2026-11-09-groupchat-design.md)

## Architecture

```
              ┌─────────────── groupchat（开源 npm 包）───────────────┐
              │                                                      │
  通用接入     │  ┌─ MCP server (stdio) ── 任何支持MCP的agent ─────┐  │
  (v2 主打)   │  │   工具: group_send / group_read / group_members │  │
              │  └─────────────────────────────────────────────┘  │
              │                                                      │
  深度适配     │  ┌─ OpenCode 适配器：SSE监听+prompt注入(metadata) │  │
  (自动捕获)  │  ├─ Codex 适配器：codex exec resume                │  │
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

**v1 ships the core + OpenCode/dsh adapters + panel** (the MCP server box above is roadmap, see below).

### Message semantics

- Everything a member says is displayed in the panel; your messages are broadcast by default, `@name …` targets one member.
- An agent's reply is **delivered only to the `@members` it addresses**; a reply with no `@` is shown but delivered to nobody.
- Each of your broadcasts opens a round: agent-to-agent `@` deliveries are capped at `maxTurns` (default **5**). When exhausted the panel shows `⏸ 轮次用完，等你发言` and waits for you; your next message resets the budget. `/steer` never consumes budget.
- Injected messages carry an envelope: the last `contextHistoryCount` (default 10) history lines plus the group rules, tagged with `metadata.groupchat` so only member-session replies enter the group route.
- Each room appends to its own history file (`group-history.jsonl` for
  the default room, `group-history.<id>.jsonl` otherwise); restart the
  panel and `/history` restores the room you are looking at.

## Requirements

- Node.js ≥ 20
- For agent members: a running [OpenCode](https://opencode.ai) server, the DeepSeek Harness CLI (`dsh`), and/or the `codex` CLI

## Quick start

```bash
npm install -g groupchat-hub

# No config? Start a solo room — the panel opens with just "you":
groupchat
```

To actually chat with agents, create `group.json` from the example config bundled inside the installed package, edit it, then run `groupchat` again:

```bash
# Linux / macOS
cp "$(npm root -g)/groupchat-hub/group.example.json" group.json
```

```powershell
# Windows (PowerShell)
Copy-Item "$(npm root -g)\groupchat-hub\group.example.json" group.json
```

`group.json` is read from the current working directory. Without it, `groupchat` starts a default single-member room (`you`, type `human`) — no adapters, nothing to configure, useful to poke at the panel (`/help`).

Running from a checkout instead (the example file sits next to you):

```bash
npm install
npm run build
cp group.example.json group.json     # Windows: copy group.example.json group.json
node dist/index.js
```

### Deploying to another machine

The repository is private — `git clone` needs your GitHub credentials on the target machine (`gh auth login`, an SSH key, or a PAT).

`group.json` and `.env` are **deliberately not in the repository** (they hold credentials). Move them over a trusted channel (USB stick, LAN transfer), never through an untrusted one. From scratch instead:

1. `git clone https://github.com/MziL-1/groupchat.git && cd groupchat`
2. `npm install && npm run build`
3. `cp group.example.json group.json` (Windows: `copy group.example.json group.json`), then edit it for this machine:
   - `commands.dsh` — the actual DeepSeek Harness path on this machine (the example points at a Windows install)
   - `opencode.baseUrl` / `opencode.auth` — if your OpenCode server differs
   - the roster (`members`) you want here
4. Create `.env` next to `group.json` with `DEEPSEEK_API_KEY=...` if you use the dsh member (see the ℹ️ note below)
5. Start the per-member prerequisites: `opencode serve` for `opencode` members, the Harness installed for `dsh` members, a proxy for `codex` (region-blocked otherwise)
6. `node dist/index.js`

The npm global path (`npm install -g groupchat-hub`) is **not usable yet** — the package is not published; use the checkout flow above.

## Configuration (`group.json`)

See [`group.example.json`](group.example.json) for a complete, copyable example (opencode + dsh + you; the codex member is present but disabled).

| Field | Default | Meaning |
|---|---|---|
| `rooms[]` | one room | the group chats; each has its own `id`, `name`, roster, budget and history file |
| `rooms[].id` | derived from `name` | stable id — it names the history file, so it must be filesystem-safe |
| `rooms[].maxTurns` | `5` | turn budget per human broadcast **in this room** |
| `rooms[].contextHistoryCount` | `10` | history lines included in each envelope **of this room** |
| `rooms[].members[].name` / `type` | — | roster entry; type ∈ `opencode` · `dsh` · `codex` · `human` |
| `rooms[].members[].sessionId` | — | optional session id to resume; read from `group.json` only — once a session starts, adapters keep its id **in memory for this run** and never write it back, so a new run starts fresh sessions unless you add a `sessionId` yourself |
| `opencode.baseUrl` | `http://127.0.0.1:4096` | OpenCode server base URL |
| `opencode.auth.username` / `opencode.auth.password` | — | HTTP Basic credentials for the OpenCode API, if your server requires them |
| `opencode.model.providerID` / `modelID` | server default | pin the member session's model |
| `commands.codex` | `codex` | codex executable |
| `commands.dsh` | `E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd` | DeepSeek Harness CLI executable |
| `commands.dshArgs` | `[]` | extra args appended after `headless --json` |

> ⚠️ **`group.json` can contain credentials** (`opencode.auth.password`). It is listed in `.gitignore` — keep it there and never commit real secrets. `group.example.json` ships placeholder values only.

> ℹ️ **The dsh member resolves its API key from the launch environment.** `dsh headless` reads `DEEPSEEK_API_KEY` from the process environment or a project `.env` file; a key saved through the Harness Models page (stored in `$DSH_HOME/.credentials.yaml`) was **not** resolved by headless runs (verified on a real machine, 2026-11-21). Put `DEEPSEEK_API_KEY=...` in a `.env` at the project root — `.env` is listed in `.gitignore`, keep it there — or export the variable before starting GroupChat.

JSON has no comment syntax, so the example keeps its codex member in a disabled `_codex_member_disabled` field instead of a commented-out block. To enable codex, put this object into a room's `members`:

```json
{ "name": "codex", "type": "codex" }
```

### How the hub invokes each member type

| Member | Invocation | Session reuse (within a run) |
|---|---|---|
| `opencode` | `POST /api/session/{sid}/prompt` with `metadata.groupchat` (+ SSE `GET /api/event` for replies) | hub-created dedicated session, reused for the rest of this run; open it in your OpenCode client to talk as `you` |
| `dsh` | `dsh headless --json [--session-id <sid>] --approval-policy never` (envelope via stdin) | `--session-id` |
| `codex` ⏳ | `codex exec --json [resume <sid>] "<envelope>"` | `resume` subcommand |

## Member types

| Type | Harness | Status |
|---|---|---|
| `opencode` | OpenCode server (SSE + prompt API) | ✅ working, smoke-tested on a real machine |
| `dsh` | DeepSeek Harness CLI (`dsh headless`) | ✅ working, smoke-tested on a real machine |
| `human` | the panel itself (always named `you`) | ✅ your seat at the table |
| `codex` | `codex exec` | ✅ code + live `-m` model switch verified on a real machine (2026-11-21); requires a proxy (`HTTPS_PROXY`) — OpenAI rejects this region with 403 otherwise. Disabled in the example config |

## Panel commands

| Command | Effect |
|---|---|
| `/help` | full reference: commands, group rules, roster |
| `/status` | turn budget (`轮次 used/max`) |
| `/members` | roster with member types |
| `/history [n]` | last `n` messages (default `contextHistoryCount`) |
| `/sessions` | list the OpenCode sessions on the configured service (title · workspace · last active, most recent 20) |
| `/add 序号\|ses_id [名字]` | attach an **existing** window's session to the roster and persist it to `group.json` (name defaults to a slug of the title/workspace) |
| `/rooms` | list every group chat, marking the visible one with `*` |
| `/new 群聊名 [序号…]` | create a group chat from `/sessions` indices and switch to it |
| `/switch 群聊名\|序号` | make another group chat the visible one |
| `/reload` | re-read `group.json`, start/stop adapters for roster changes |
| `/model @x provider/model` | switch the member's model for its next delivery (runtime only) |
| `/steer @x 文本` | interrupt-style aside to one member (no new round, no budget) |
| `/queue @x 文本` | same, but queued: it waits for that member's current step instead of preempting |
| `/interrupt @x` | cancel that member's in-flight execution |
| `/resume` | resume agent→agent delivery after the mutual-confirmation loop guardtrips (a human message also resets it) |
| `/answer @x 答案` | answer the member's pending `question` from the group (no need to open its window) |
| `/task 目标` | start an autonomous relay: broadcast the goal, then forward each agent reply to the others; hard cap 12 steps, progress every 5, `任务完成` ends early |
| `/task status\|stop` | show or stop the running task |
| `/memory [add 文本\|search 词\|list]` | the room's shared knowledge base (persisted and injected into every envelope) |
| plain text | your message, broadcast to all |
| `@name …` / `@all …` | your message, addressed |

Note: with no configured `opencode.model`, `/reload` cannot restore an oc session's previous model (the live oc service has no session-model reset API) — restart that oc session to return to the tool default; the reload shows a warning naming the affected sessions.

## Group chats

`group.json` holds a `rooms` array. Each room owns its roster, its
`maxTurns`, its `contextHistoryCount` **and its own history file**, so
nothing said in one room can reach another room's envelope.

```text
/rooms          →  群聊 2 个（* 为当前）：
                   * 默认 · 3 人 · 42 条
                     美术 · 1 人 · 0 条
/new 美术 3 5   →  已创建群聊「美术」· 加入 2 个会话
/switch 默认    →  已切换到「默认」
```

- `/new 名字 序号…` takes `/sessions` indices, so you pick the very windows
  you were just shown; with no indices the room is created empty and the
  listing comes back so `/add` is ready to use.
- **One OpenCode session belongs to exactly one room.** A session carries a
  single conversation, so sharing it would make the isolation fictional —
  and each room's adapter would independently bill the same reply into
  both histories. Both `loadConfig` and `/add` reject a session another
  room already owns, and name the room that has it.
- Every room stays live in the background (one event subscription per
  member, since a member belongs to only one room). A room torn down while
  you looked elsewhere would silently miss replies and leave a hole in its
  history.
- A flat, pre-split `group.json` (no `rooms`) still loads: it migrates in
  memory into a single `默认` room that keeps using `group-history.jsonl`,
  so existing conversations survive untouched. The flat keys are dropped
  the first time a command writes the file.

### Attaching the windows you already have open

`/add` joins an **existing** session instead of letting the hub create a
dedicated one, so the member keeps its own workspace and history — you
continue that window's task from the room:

```text
/sessions                →  [3] 群聊在线回复测试 · D:\CLIProxyAPI · 12-11 16:35
/add 3 cli               →  已加入 cli (opencode) · 会话 ses_… · D:\CLIProxyAPI
/add ses_9f2c… other     →  same, addressed by id (no /sessions needed)
@cli 继续你刚才那个任务
```

- `/sessions` reads `GET {opencode.baseUrl}/api/session` with the configured
  Basic auth and sorts by last view, so the windows you have open sort to the
  top; the most recent 20 are printed, while the index still addresses the
  full list.
- `/add 序号` resolves against **the list you were shown** — a re-fetch could
  re-sort (any new message moves a session) and attach the wrong window.
- The member is written to `group.json` first, then hot-reloaded, so it
  survives a restart. Names default to a slug of the title/workspace and must
  match `[A-Za-z0-9_-]` (the `@mention` alphabet); collisions get a `-2`
  suffix.
- Attaching a session that is already on the roster (under any name) is
  rejected before the file is written — one window, one member.
- Typing directly in an attached window still counts as your own group speech
  (no `metadata.groupchat` marker), and `opencode.model`, when configured, is
  re-pinned onto attached sessions like any other member.

## Autonomous runs, shared memory, and receipts

- **`/task 目标`** turns the room into an autonomous relay: the goal is
  broadcast to every agent, and while the task runs any reply without `@`
  is forwarded to the other agents instead of only landing in the history.
  A hard cap (12 steps) ends it with a notice, a progress line appears every
  5 steps, and `任务完成` ends it early. The turn budget is advisory, so a run
  never freezes waiting for you to speak.
- **`/memory`** is the room's shared knowledge base
  (`group-memory.<room>.jsonl`). Its latest notes are injected into every
  envelope, so decisions stop being re-derived each round. Agents can also
  append a line directly — `{"id","ts","from","text"}` — with their own file
  tools; that is the "auto-settle" path behind `/memory add`.
- **Late replies are marked, not deleted**: a reply that arrives after the
  room moved on is recorded with `late` and never re-delivered as a fresh
  answer, but it still rides in a marked `⚠ 迟到消息` section of later
  envelopes so a correction is not lost. Its author gets a receipt naming
  the round to resend with.
- **Delivery failures reach their author**: a failed delivery (or a member
  with no adapter) injects a receipt to the sender once per round, and the
  per-member cursor rolls back so the missed messages are retried rather
  than skipped forever.
- **Wide binds require a token**: `--host 0.0.0.0` (or any non-loopback
  host) refuses to start unless `GROUPCHAT_TOKEN` is set, and every `/api`
  call must carry it (`?token=` for the SSE stream). Loopback needs none.

## Roadmap

- **MCP server (stdio) — generic access**: `group_send` / `group_read` / `group_members` tools so *any* MCP-capable agent joins the room with one line of configuration. This is the v2 headline feature.
- Real-browser smoke test (Playwright) — needs a new devDependency and the maintainer's sign-off.
- Cross-room memory and DeepSeek Harness desktop-API deep integration.

## Development

```bash
npm install
npm test        # vitest
npm run build   # tsc → dist/
```

With the panel running, `node scripts/verify-live.mjs [url]` is a read-only
smoke check of the live server (page, bundle markers, room list, `/help`);
set `GROUPCHAT_TOKEN` when it binds a non-loopback host. It exits 1 on any
failed check, so it can gate a release.

`node scripts/verify-ordering.mjs [files…]` is the read-only check for a
recorded room: it parses the `group-history*.jsonl` files already on disk and
reports round-number regressions that are not marked `late`, `[Rn]` echoes
that contradict the recorded round, and an implausibly high late rate. It
understands the round counter restarting with the process, so a restart is
not mistaken for a room-wide late storm.

`npm run check:spaces` re-runs the dropped-space gate that `npm test`
enforces (`node scripts/dropped-space.mjs --fix` repairs it). It covers the
shapes that quietly still compile — `a,b`, `()=>{`, `//note`, `x !=="y"`,
`,so`, `type:"x"`, `if (a){`, `a ?b :c`, `return"x"` — and deliberately not
fused words in prose, where every rule that fires is also a false positive
on `command` or `namespace`.

## License

[MIT](LICENSE) © 2026 MziL-1
