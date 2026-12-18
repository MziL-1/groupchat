import {
  appendMember,
  createRoom,
  loadConfig,
  roomView,
summarize,
} from "../config.js";
import type { GroupMessage, History } from "../history.js";
import { Memory, memoryFileFor } from "../memory.js";
import type { Hub } from "../hub.js";
import {
  listOpenCodeSessions,
  renderSessionList,
  type SessionCache,
  type SessionInfo,
} from "../opencodeSessions.js";
import type { RoomNav } from "../rooms.js";
import type { AppConfig, Member } from "../types.js";
import { DEFAULT_ROOM_ID } from "../types.js";

/**
 * Everything `handleCommand` needs to dispatch a slash command.
 *
 * `sessions` holds the last `/sessions` listing so that `/add 序号`
 * resolves against exactly what the human saw: afresh fetch could
 * re-sort under them (any new message moves a session) and attach the
 * wrong window. `fetchFn` is the session-list transport, injected by
 * tests.
 *
 * `roomNav` is the panel's room set. Commands that create or switch
 * chats need it; without it they fall back to `DEFAULT_ROOM_ID` and
 * `/rooms`,`/switch` report that there is nothing to navigate. Every
 * other command is already room-scoped by construction: `hub`, `history`
 * and `sessions` all belong to whichever room is visible.
 */
export interface CommandContext {
  hub: Hub;
  configPath: string;
  history: History;
  sessions?: SessionCache;
  fetchFn?: typeof fetch;
  roomNav?: RoomNav;
  /**
   * The room's shared notebook. Omitted by callers that do not care
   * (and by every test that only exercises other commands) — `/memory`
   * then derives one from the active room's file name, which isexactly
   * what the panel and the web server want; tests inject one rooted in
   * a temp dir so the command never writes into the repository.
   */
  memory?: Memory;
}

/**
 * Command output: a synchronousecho, `null` for "not a command" (the
 * caller forwards the line as human speech), or a promise for the
 * commands that talk to the network (`/sessions`, and`/new` when it has
 * to list sessions for the caller to pick from). The caller renders a
 * promise's resolution as the echo once it lands, so async output still
 * appears after its side effects instead of racing the message flow.
 */
export type CommandResult = string | null | Promise<string>;

/** The room `/add`, `/new` and `/reload` persist against. */
function activeRoomId(ctx: CommandContext): string {
  return ctx.roomNav?.currentId() ?? DEFAULT_ROOM_ID;
}

/**
 * `/help` 全量参考，三段渲染：
 * ① 可用命令（十二行，`/model` 行尾带例子，`/reload` 行说明运行时模型回
 *    配置默认，`/add` 行说明序号来自 `/sessions`，群聊三行说明新建/切换）；
 * ② 群规则（@ 寻址、轮次消耗、信封构成，条数取 `cfg.contextHistoryCount`）；
 *③ 名册（每成员当前模型与会话状态——模型读 `hub.modelOf`，
 *    即配置默认或 `/model` 运行时切换后的单一事实）。
 */
function renderHelp(ctx: CommandContext): string {
  const members = ctx.hub.cfg.members;

  const commands = [
    "可用命令：",
    "/help 帮助",
    "/status 轮次预算",
    "/members 名册",
    "/history [n] 最近消息",
    "/model @x provider/model 切换成员模型，下一条投递生效；例：/model @oc deepseek/deepseek-flash",
    "/sessions 列出本机 OpenCode 会话（窗口）",
"/add 序号|ses_id [名字] 把已有窗口拉进当前群聊（序号来自 /sessions）",
    "/rooms 列出全部群聊",
    "/new 群聊名 [序号…] 新建群聊并切换过去（序号来自 /sessions）",
    "/switch 群聊名|序号 切换当前群聊",
    "/reload 重载配置，运行时模型回配置默认",
    "/steer @x 文本插话",
    "/queue @x 文本 强制排队投递（不打断正在执行的任务）",
    "/answer @x 答案 在群里回答该成员刚提的问题（不用切 OpenCode 窗口）",
    "/memory [add 文本|search 词|list] 房间共享知识库：沉淀跨轮结论，agent 也能直接读该文件",
    "/task 目标 任务模式：agent 自主接力，硬上限 + 定期汇报；/task stop 结束",
    "/interrupt @x 中断该成员正在跑的执行（长工具/跑飞时用）",
    "/resume 恢复被「互认循环熔断」暂停的 agent→agent 投递（人类发言也会自动恢复）",
  ];

  const rules = [
    "群规则：",
    "不带 @ 广播给全员，带 @ 只有被 @ 的成员收到",
    "你每说一句开一轮，被 @ 的回复计 1 轮；超过参考上限只提示、不拦截",
    `信封 = 群规则 + 最近 ${ctx.hub.cfg.contextHistoryCount} 条历史`,
  ];

  const roster = members.map((member) => {
    if (member.type === "human") return `${member.name} (human) · —`;
    const model = ctx.hub.modelOf(member.name);
    const modelText = model ? `${model.providerID}/${model.modelID}` : "默认";
    const sessionText = member.sessionId ? "已建立" : "未建立";
    return `${member.name} (${member.type}) · 模型 ${modelText} · 会话${sessionText}`;
  });

  return [
    ...commands,
    "",
    ...rules,
    "",
    `名册 ${members.length} 人 · 工作目录 ${process.cwd()}：`,
    ...roster,
  ].join("\n");
}

function formatMessages(messages: GroupMessage[]): string {
  if (messages.length === 0) return "（暂无消息）";
  return messages.map((m) => `${m.from}: ${m.text}`).join("\n");
}

/** Last path segment of a workspace, handling both separators. */
function basename(directory: string): string {
  const parts = directory.split(/[\\/]/).filter((p) => p !== "");
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

/**
 * Derive a roster name for an attached session: the session title, else
 * the workspace folder, slugged to the `[A-Za-z0-9_-]` alphabet that
 * `parseMentions` can address (a Chinese title slugifies to nothing and
 * falls back to `w`). Collisions get a `-2`, `-3` suffix rather than
 * being rejected, so `/add` never fails on naming alone.
 */
function autoName(session: SessionInfo, taken: readonly string[]): string {
  const source =
    session.title !== "" ? session.title : basename(session.directory);
  const slug = source
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = slug !== "" ? slug : "w";
  let candidate = base;
  let n = 2;
  while (taken.includes(candidate)) {
    candidate = `${base}-${n}`;
    n++;
  }
  return candidate;
}

/** Resolve `/add`'s first token toa session, or explain why not. */
function resolveSession(
  ref: string,
  ctx: CommandContext,
): SessionInfo | string {
  if (ref.startsWith("ses_")) {
    const known = ctx.sessions?.list.find((s) => s.id === ref);
    // An id straight off the wire: identity is exact, so title/directory
    // (display only) may be missing from the cache.
    return known ?? { id: ref, title: "", directory: "", viewed: 0 };
  }
  const list = ctx.sessions?.list ?? [];
  if (list.length === 0) {
    return "先执行 /sessions 列出会话，再 /add 序号 名字";
  }
  const index = Number(ref);
  if (!Number.isInteger(index) || index < 1 || index > list.length) {
    return `序号超出范围：${ref}（可用 1-${list.length}）`;
  }
  return list[index - 1]!;
}

/**
 * `/add` — attach an existing OpenCode window to the *visible* room.
 *
 * The member is persisted to `group.json` first (so a restart keeps the
 * window) and only then hot-reloaded into the live hub, which starts its
 * adapter: the session id is already set, so the adapter subscribes to
 * that window's events without creating a session of its own.
 */
function addSession(arg: string, ctx: CommandContext): string {
  const tokens = arg === "" ? [] : arg.split(/\s+/);
  if (tokens.length < 1 || tokens.length >2) {
    return "用法：/add 序号|ses_id [名字]";
  }

  const session = resolveSession(tokens[0]!, ctx);
  if (typeof session === "string") return session;

  const roomId = activeRoomId(ctx);
  const taken = ctx.hub.cfg.members.map((m) => m.name);
  const name = tokens.length === 2 ? tokens[1]! : autoName(session, taken);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    return `成员名只能用字母、数字、_、-：${name}`;
  }

  try {
    const app = appendMember(ctx.configPath, roomId, {
      name,
      type: "opencode",
      sessionId: session.id,
    });
    ctx.hub.reload(roomView(app, roomId));
    const where = session.directory !== ""? ` · ${session.directory}` : "";
    return `已加入 ${name} (opencode) · 会话 ${session.id}${where}`;
  } catch(error) {
    const message = error instanceof Error ? error.message : String(error);
    return `加入失败：${message}`;
  }
}

/**
 * `/new` — create a group chat and switch to it.
 *
 * Members come from `/sessions` indices so the callerpicks the very
 * windows they were shown; with no indices the room is created empty and
 * the listingis fetched on the way out, so `/add` is immediately usable.
 *
 * The switch (`roomNav.open`) happens *before* the first `await`, so
 * `handleCommand` still returns synchronously from the caller's point of
 * view and the panel can tella room switch happened and carry the echo
 * across the remount.
 */
function newRoom(arg: string, ctx: CommandContext): CommandResult {
  const tokens = arg === "" ? [] : arg.split(/\s+/);
  if (tokens.length === 0) return "用法：/new 群聊名 [序号…]";

  const name = tokens[0]!;
  const refs = tokens.slice(1);
  const cached = ctx.sessions?.list ?? [];

  const members: Member[] = [];
  for (const ref of refs) {
    const index = Number(ref);
    if (!Number.isInteger(index) || index < 1 || index > cached.length) {
      return `序号超出范围：${ref}（先执行 /sessions，可用 1-${cached.length}）`;
    }
    const session = cached[index - 1]!;
    members.push({
      name: autoName(session, []),
      type: "opencode",
      sessionId: session.id,
    });
  }

  let app: AppConfig;
  try {
    app = createRoom(ctx.configPath, { name, members });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `新建失败：${message}`;
}

  const room = app.rooms.find((r) => r.name === name);
  if (!room) return "新建失败：写入后未找到该群聊";
  ctx.roomNav?.open(room);

  const head =
    members.length > 0
      ? `已创建群聊「${room.name}」· 加入 ${members.length} 个会话`
      : `已创建群聊「${room.name}」· 暂无成员，先 /sessions 再 /add`;
  if (members.length > 0) return head;

  // No indices: hand back the picker so `/add` has something to index.
  const cfg = ctx.hub.cfg;
  const fetchFn = ctx.fetchFn ?? fetch;
  return listOpenCodeSessions(cfg, fetchFn).then(
    (list) => {
      if (ctx.sessions) ctx.sessions.list = list;
      return `${head}\n${renderSessionList(list)}`;
    },
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      return `${head}\n（会话列表查询失败：${message}）`;
    },
  );
}

/**
 * Dispatch one slash command. Returns the echo text to display under the
 * message flow, `null` when `line` is not a command (the caller should
 * forward it as a human message), or a promise of the echo for the
 * commands that await the network.
 *
 * Command side-effects (`hub.steer`, `hub.reload`, the config write)
 * run before the echo is returned, so the caller can refresh its view
 * first and append the echo last — `/steer` deliberately echoes a short
 * acknowledgment instead of the text, because `hub.steer` already
 * appends the message row itself.
 */
export function handleCommand(
  line: string,
  ctx: CommandContext,
): CommandResult {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return null;

        const space = trimmed.indexOf(" ");
  const cmd = space === -1 ? trimmed : trimmed.slice(0, space);
  const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();

  switch (cmd) {
    case "/help":
      return renderHelp(ctx);
        case "/status": {
      const state= ctx.hub.budget.state();
const line = `轮次 ${state.used}/${state.max} · ${state.active ? "进行中" : "未开始"}`;
      const st = ctx.hub.taskState();
      const task = st === null
        ? ""
        : `\n任务：${st.goal}（第 ${st.steps}/${st.maxSteps} 步）`;
      // 熔断时必须在状态里可见，否则"它们怎么不动了"只能靠猜。
      const fuse = ctx.hub.loopGuardPaused
        ? "\n⏸ 循环熔断中：agent→agent 投递已暂停（/resume 或你发言恢复）"
        : "";
      return `${line}${task}${fuse}`;
    }
    case "/members": {
      const members = ctx.hub.cfg.members;
      const roster = members.map((m) => `${m.name} (${m.type})`);
      return [`名册 ${members.length} 人：`, ...roster].join("\n");
    }
    case "/rooms": {
      const nav = ctx.roomNav;
      if (!nav || nav.runtimes.length === 0) return "（没有群聊）";
      const active = nav.currentId();
      const lines = nav.runtimes.map((room) => {
        const mark= room.id === active ? "*" : " ";
        return `${mark} ${room.name} · ${room.hub.cfg.members.length} 人 · ${room.history.all().length} 条`;
      });
      return [
        `群聊 ${nav.runtimes.length} 个（* 为当前）：`,
        ...lines,
        "用法：/new 群聊名 [序号…] 新建 · /switch 群聊名 切换",
      ].join("\n");
    }
    case "/switch": {
      const nav = ctx.roomNav;
      if (!nav) return "当前环境不支持切换群聊";
      if (arg === "") return "用法：/switch 群聊名|序号";
      const byIndex = /^\d+$/.test(arg)
        ? nav.runtimes[Number(arg) - 1]
        : undefined;
      const target =
        nav.runtimes.find((r) => r.name === arg) ??
        nav.runtimes.find((r) => r.id === arg) ??
        byIndex;
      if (!target) return `没有群聊「${arg}」，/rooms 查看`;
      if (target.id === nav.currentId()) return `已经在群聊「${target.name}」`;
      nav.go(target.id);
      return `已切换到「${target.name}」`;
    }
    case "/new":
      return newRoom(arg, ctx);
    case "/history": {
      if (arg === "") {
        return formatMessages(
          ctx.history.last(ctx.hub.cfg.contextHistoryCount),
        );
      }
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 0) return "用法：/history [n]";
      return formatMessages(ctx.history.last(n));
    }
    case "/sessions": {
      const fetchFn = ctx.fetchFn ?? fetch;
      return listOpenCodeSessions(ctx.hub.cfg, fetchFn).then(
        (list) => {
          // Cache the ordering the human is about to read: `/add 序号`
          // must index THIS list, not a later re-sorted fetch.
          if (ctx.sessions) ctx.sessions.list = list;
          return renderSessionList(list);
        },
        (error) => {
          const message =
            error instanceof Error ? error.message : String(error);
          return `查询会话失败：${message}`;
        },
      );
    }
    case "/add":
      return addSession(arg, ctx);
    case "/reload": {
      try {
        const app = loadConfig(ctx.configPath);
        // The panel reconciles every room; without it (unit tests) only
        // the visible hub can be reloaded.
        if (ctx.roomNav) return ctx.roomNav.apply(app);
        ctx.hub.reload(roomView(app, activeRoomId(ctx)));
        return summarize(app);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `重载失败：${message}`;
      }
    }
    case "/steer": {
      if (arg === "") return "用法：/steer @x 文本";
      ctx.hub.steer(arg);
      // hub.steer already appended the history row — do not echo itagain.
      return "steer 已发送";
    }
    case "/queue": {
      if (arg === "") return "用法：/queue @x 文本";
      // humanSay opens the round, appends history and delivers — only the
      // delivery mode differs (queue forces the agent to finish its task).
      ctx.hub.humanSay(arg, undefined, "queue");
      return "已按排队投递";
    }
    case "/task": {
      if (arg === "" || arg === "status") {
        const st = ctx.hub.taskState();
        if (st === null) {
          return "当前没有进行中的任务。用法：/task 目标（启动）；/task stop 结束";
        }
        return `任务进行中：${st.goal}（第 ${st.steps}/${st.maxSteps} 步，每 ${st.reportEvery} 步汇报）`;
      }
      if (arg === "stop") {
        const had = ctx.hub.taskState() !== null;
        ctx.hub.stopTask("人工停止");
        return had ? "任务已停止" : "当前没有进行中的任务";
      }
      ctx.hub.startTask(arg);
      const st = ctx.hub.taskState();
      return `已启动任务：${arg}（硬上限 ${st?.maxSteps ?? 0} 步，每 ${st?.reportEvery ?? 0} 步汇报）`;
    }
    case "/interrupt": {
      const match = /^@(\S+)$/.exec(arg);
      if (!match) return "用法：/interrupt @x";
      return ctx.hub.interrupt(match[1]!).then(
        (ok) => (ok ? `已中断 ${match[1]} 的执行` : `未能中断：${match[1]} 当前没有正在执行的任务`),
        (error) =>
          `中断失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    case "/resume": {
      // 循环熔断的手动复位口（人类发言也会自动复位）；幂等。
      return ctx.hub.resumeLoopGuard()
        ? "已恢复 agent→agent 投递"
        : "当前没有被熔断的投递";
    }
    case "/answer": {
      const match = /^@(\S+)\s+([\s\S]+)$/.exec(arg);
      if (!match) return "用法：/answer @x 你的答案";
      return ctx.hub
        .answerQuestion(match[1]!, match[2]!)
        .then(
          (ok) =>
            ok
              ? `答案已回投给 ${match[1]}`
              : `回投失败：${match[1]} 当前没有待答提问`,
          (error) =>
            `回投失败：${error instanceof Error ? error.message : String(error)}`,
        );
    }
    case "/memory": {
      const memory =
        ctx.memory ?? new Memory(memoryFileFor(activeRoomId(ctx)));
      const trimmed = arg.trim();
if (trimmed === "" || trimmed === "list") {
        const rendered = memory.render();
        return rendered === ""
          ? "共享记忆：还没有条目（/memory add 文本）"
          : `共享记忆：${rendered}`;
      }
      const space = trimmed.indexOf(" ");
      const verb = space === -1 ? trimmed : trimmed.slice(0, space);
      const body = space === -1 ? "" : trimmed.slice(space + 1).trim();
      if (verb === "add") {
        if (body === "") return "用法：/memory add 要沉淀的结论";
        const author =
          ctx.hub.cfg.members.find((m) => m.type === "human")?.name ?? "you";
        memory.add(author, body);
        return `已记入共享记忆（${memory.all().length} 条）`;
      }
      if (verb === "search") {
        if (body === "") return "用法：/memory search 关键词";
        const hits = memory.search(body);
        if (hits.length === 0) return `共享记忆里没有匹配：${body}`;
        return hits.map((n) => `- ${n.text} —— ${n.from}`).join("\n");
      }
      return "用法：/memory [add 文本 | search 关键词 | list]";
    }
    case "/model": {
      const tokens = arg === "" ? [] : arg.split(/\s+/);
      if (tokens.length !== 2) return "用法：/model @x provider/model";
      const mention = /^@(.+)$/.exec(tokens[0]);
      if (!mention) return "用法：/model @x provider/model";
      const name = mention[1];
      const slash = tokens[1].indexOf("/");
      if (slash <= 0 || slash >= tokens[1].length - 1) {
        return "用法：/model @x provider/model";
      }
      const providerID = tokens[1].slice(0, slash);
      const modelID = tokens[1].slice(slash + 1);
      const member = ctx.hub.cfg.members.find((m) => m.name === name);
      if (!member) return `成员 ${name} 不在名册`;
      if (!ctx.hub.setModel(name, { providerID, modelID })) {
        return "该成员不支持运行时切模型";
      }
      return `已切换 ${name} 的模型：${providerID}/${modelID}（下一条投递生效）`;
    }
    default:
      return "未知命令，输入 /help 查看帮助";
  }
}
