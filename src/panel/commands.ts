import { loadConfig } from "../config.js";
import type { GroupMessage, History } from "../history.js";
import type { Hub } from "../hub.js";

/** Everything `handleCommand` needs to dispatch a slash command. */
export interface CommandContext {
  hub: Hub;
  configPath: string;
  history: History;
}

/**
 * `/help` 全量参考，三段渲染：
 * ① 可用命令（七行，`/model` 行尾带例子，`/reload` 行说明运行时模型回配置默认）；
 * ② 群规则（@ 寻址、轮次消耗、信封构成，条数取 `cfg.contextHistoryCount`）；
 * ③ 名册（每成员当前模型与会话状态——模型读 `hub.modelOf`，
 * 即配置默认或 `/model` 运行时切换后的单一事实）。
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
    "/reload 重载配置，运行时模型回配置默认",
    "/steer @x 文本插话",
  ];

  const rules = [
    "群规则：",
    "不带 @ 广播给全员，带 @ 只有被 @ 的成员收到",
    "你每说一句开一轮，被 @ 的回复耗 1 轮，轮次用完显示 ⏸ 等你发言",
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
      return renderHelp(ctx);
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
