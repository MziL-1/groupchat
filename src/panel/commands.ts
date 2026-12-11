import { appendMember, loadConfig } from "../config.js";
import type { GroupMessage, History } from "../history.js";
import type { Hub } from"../hub.js";
import {
  listOpenCodeSessions,
  renderSessionList,
  type SessionCache,
  type SessionInfo,
} from "../opencodeSessions.js";

/**
 * Everything `handleCommand` needs to dispatch a slash command.
 *
 * `sessions` holds the last `/sessions` listing so that `/add 序号`
 * resolves against exactly what the human saw: a fresh fetch could
 * re-sort under them (any new message moves a session) and attach the
 * wrong window. `fetchFn` is the session-list transport, injected by
 * tests.
 */
export interface CommandContext {
  hub: Hub;
configPath: string;
  history: History;
  sessions?: SessionCache;
  fetchFn?: typeof fetch;
}

/**
 * Command output: a synchronous echo, `null` for "not a command" (the
 * caller forwards the line as human speech), or a promise for the one
 * command that talks to the network (`/sessions`). The caller renders a
 * promise'sresolution as the echo once it lands, so async output still
 * appears after its side effects instead of racing the message flow.
 */
export type CommandResult = string | null | Promise<string>;

/**
 * `/help` 全量参考，三段渲染：
 *① 可用命令（九行，`/model` 行尾带例子，`/reload` 行说明运行时模型回
 *    配置默认，`/add` 行说明序号来自 `/sessions`）；
 * ② 群规则（@ 寻址、轮次消耗、信封构成，条数取 `cfg.contextHistoryCount`）；
 * ③ 名册（每成员当前模型与会话状态——模型读 `hub.modelOf`，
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
    "/add 序号|ses_id [名字] 把已有窗口拉进群聊（序号来自 /sessions）",
"/reload 重载配置，运行时模型回配置默认",
    "/steer @x 文本插话",
  ];

  const rules = [
    "群规则：",
    "不带 @ 广播给全员，带 @ 只有被 @ 的成员收到",
"你每说一句开一轮，被 @ 的回复耗 1轮，轮次用完显示 ⏸ 等你发言",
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

/** Last path segment of aworkspace, handling both separators. */
function basename(directory: string): string {
  const parts = directory.split(/[\\/]/).filter((p) => p !== "");
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

/**
 * Derive a roster name for an attached session: the session title, else
 * the workspace folder, slugged to the `[A-Za-z0-9_-]` alphabet that
 * `parseMentions` can address (a Chinese title slugifies to nothing and
 * falls back to `w`). Collisions geta `-2`, `-3` suffix rather than
 * being rejected, so `/add` never fails on namingalone.
 */
function autoName(session: SessionInfo, taken: readonly string[]): string {
  const source = session.title !== "" ? session.title : basename(session.directory);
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

/** Resolve `/add`'s first token to a session, or explain why not. */
function resolveSession(
  ref: string,
  ctx: CommandContext,
): SessionInfo | string {
  if (ref.startsWith("ses_")) {
                const known = ctx.sessions?.list.find((s) =>s.id === ref);
    // An id straight off the wire: identity is exact, so title/directory
    // (display only) may be missing from the cache.
        return known ?? { id: ref, title: "", directory:"", viewed: 0 };
  }
  const list = ctx.sessions?.list ?? [];
  if (list.length === 0)
    return "先执行 /sessions 列出会话，再 /add序号 名字";
  const index = Number(ref);
  if (!Number.isInteger(index) || index < 1 || index > list.length) {
    return `序号超出范围：${ref}（可用 1-${list.length}）`;
  }
  return list[index - 1]!;
}

/**
 * `/add` — attach an existing OpenCode window to the roster.
 *
 * The member is persisted to `group.json` first (so a restart keeps the
     * window) and only then hot-reloaded into the live hub, which starts its
 * adapter: the session id is already set, so the adapter subscribes to
 * that window's events without creating a session of its own.
 */
function addSession(arg: string, ctx: CommandContext): string {
  const tokens = arg === "" ? [] : arg.split(/\s+/);
        if (tokens.length < 1 || tokens.length > 2) {
    return "用法：/add 序号|ses_id [名字]";
  }

  const session = resolveSession(tokens[0]!, ctx);
  if (typeof session === "string") return session;

  const taken = ctx.hub.cfg.members.map((m) => m.name);
  const name =tokens.length === 2 ? tokens[1]! : autoName(session, taken);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    return `成员名只能用字母、数字、_、-：${name}`;
  }

  try {
    const cfg = appendMember(ctx.configPath, {
      name,
      type: "opencode",
      sessionId: session.id,
    });
    ctx.hub.reload(cfg);
    const where = session.directory !== "" ? ` · ${session.directory}` :"";
    return `已加入 ${name} (opencode) · 会话 ${session.id}${where}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
        return `加入失败：${message}`;
  }
}

/**
 * Dispatch one slash command. Returns the echo text to display under the
 * message flow, `null` when `line` is not a command (the caller should
 * forward it as a human message), or a promise of the echo for
 * `/sessions` (the only command that awaits the network).
 *
 * Command side-effects (`hub.steer`, `hub.reload`, the sessioncache
 * write) run before the echo is returned, so the caller can refresh its
 * view first and append the echo last — `/steer`deliberately echoes a
 * short acknowledgment instead of the text, because `hub.steer` already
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
    case"/status": {
      const state = ctx.hub.budget.state();
      return`轮次 ${state.used}/${state.max} · ${state.active ? "进行中" : "未开始"}`;
    }
    case "/members":{
      const members = ctx.hub.cfg.members;
      const roster = members.map((m) => `${m.name} (${m.type})`);
      return [`名册 ${members.length} 人：`, ...roster].join("\n");
    }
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
    case"/sessions": {
      const fetchFn = ctx.fetchFn ?? fetch;
      return listOpenCodeSessions(ctx.hub.cfg, fetchFn).then(
        (list) => {
          //Cache the ordering the human is about to read: /add 序号 must
          // index THISlist, not a later re-sorted fetch.
          if (ctx.sessions) ctx.sessions.list = list;
          return renderSessionList(list);
        },
        (error) => {
          const message = error instanceof Error ? error.message : String(error);
          return `查询会话失败：${message}`;
        },
      );
    }
    case "/add":
      return addSession(arg, ctx);
    case "/reload": {
      try {
        const cfg = loadConfig(ctx.configPath);
        ctx.hub.reload(cfg);
        return `已重载 ${cfg.members.length} 名成员`;
      } catch (error) {
        const message = error instanceof Error ? error.message :String(error);
        return `重载失败：${message}`;
      }
    }
    case "/steer": {
      if (arg === "") return "用法：/steer @x 文本";
      ctx.hub.steer(arg);
      // hub.steeralready appended the history row — do not echo it again.
      return "steer 已发送";
    }
    case "/model": {
      const tokens = arg === "" ? [] : arg.split(/\s+/);
      if (tokens.length !== 2) return "用法：/model @x provider/model";
      const mention = /^@(.+)$/.exec(tokens[0]);
                  if (!mention)
        return "用法：/model @x provider/model";
      const name = mention[1];
            const slash = tokens[1].indexOf("/");
      if (slash <= 0 || slash>= tokens[1].length - 1)
        return "用法：/model @x provider/model";
      const providerID = tokens[1].slice(0, slash);
      const modelID = tokens[1].slice(slash + 1);
      const member = ctx.hub.cfg.members.find((m) => m.name === name);
      if (!member) return`成员 ${name} 不在名册`;
      if (!ctx.hub.setModel(name, { providerID, modelID }))
                return "该成员不支持运行时切模型";
      return `已切换 ${name} 的模型：${providerID}/${modelID}（下一条投递生效）`;
    }
    default:
      return "未知命令，输入 /help 查看帮助";
  }
}
