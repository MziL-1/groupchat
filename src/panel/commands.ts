import { loadConfig } from "../config.js";
import type { GroupMessage, History } from "../history.js";
import type { Hub } from "../hub.js";

/** Everything `handleCommand` needs to dispatch a slash command. */
export interface CommandContext {
  hub: Hub;
  configPath: string;
  history: History;
}

const HELP = [
  "可用命令：",
  "/help 帮助",
  "/status 轮次预算",
  "/members 名册",
  "/history [n] 最近消息",
  "/reload 重载配置",
  "/steer @x 文本插话",
].join("\n");

function formatMessages(messages: GroupMessage[]): string {
  if (messages.length === 0) return "（暂无消息）";
  return messages.map((m) => `${m.from}: ${m.text}`).join("\n");
}

/**
 * Dispatch one slash command. Returns the echo text to display under the
 * message flow, or `null` when `line` is not a command (the caller should
 * forward it as a human message). Command side-effects (`hub.steer`,
 * `hub.reload`) run before the echo is returned, so the caller can refresh
 * its view first and append the echo last — `/steer` deliberately echoes a
 * short acknowledgment instead of the text, because `hub.steer` already
 * appends the message row itself.
 */
export function handleCommand(
  line: string,
  ctx: CommandContext,
): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return null;

  const space = trimmed.indexOf(" ");
  const cmd = space === -1 ? trimmed : trimmed.slice(0, space);
  const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();

  switch (cmd) {
    case "/help":
      return HELP;
    case "/status": {
      const state = ctx.hub.budget.state();
      return `轮次 ${state.used}/${state.max} · ${state.active ? "进行中" : "未开始"}`;
    }
    case "/members": {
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
    case "/reload": {
      try {
        const cfg = loadConfig(ctx.configPath);
        ctx.hub.reload(cfg);
        return `已重载 ${cfg.members.length} 名成员`;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `重载失败：${message}`;
      }
    }
    case "/steer": {
      if (arg === "") return "用法：/steer @x 文本";
      ctx.hub.steer(arg);
      // hub.steer already appended the history row — do not echo it again.
      return "steer 已发送";
    }
    case "/model": {
      const tokens = arg === "" ? [] : arg.split(/\s+/);
      if (tokens.length !== 2) return "用法：/model @x provider/model";
      const mention = /^@(.+)$/.exec(tokens[0]);
      if (!mention) return "用法：/model @x provider/model";
      const name = mention[1];
      const slash = tokens[1].indexOf("/");
      if (slash <= 0 || slash >= tokens[1].length - 1)
        return "用法：/model @x provider/model";
      const providerID = tokens[1].slice(0, slash);
      const modelID = tokens[1].slice(slash + 1);
      const member = ctx.hub.cfg.members.find((m) => m.name === name);
      if (!member) return `成员 ${name} 不在名册`;
      if (!ctx.hub.setModel(name, { providerID, modelID }))
        return "该成员不支持运行时切模型";
      return `已切换 ${name} 的模型：${providerID}/${modelID}（下一条投递生效）`;
    }
    default:
      return "未知命令，输入 /help 查看帮助";
  }
}
