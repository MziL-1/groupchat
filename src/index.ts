#!/usr/bin/env node
import { existsSync } from "node:fs";
import type { GroupAdapter } from "./adapters/adapter.js";
import { CodexAdapter } from "./adapters/codex.js";
import { DshAdapter } from "./adapters/dsh.js";
import { OpenCodeAdapter } from "./adapters/opencode.js";
import { loadConfig } from "./config.js";
import { History } from "./history.js";
import { Hub } from "./hub.js";
import { HISTORY_FILE, runPanel } from "./panel/app.js";
import { RoundBudget } from "./rounds.js";
import type { GroupConfig, Member } from "./types.js";

/**
 * Defaults used when no `group.json` sits in the working directory, so
 * `groupchat` starts a solo room (`you`) out of the box — a roster with no
 * agent members, so `adapterFor` below builds no adapters for it.
 */
function defaultConfig(): GroupConfig {
  return {
    maxTurns: 5,
    contextHistoryCount: 10,
    members: [{ name: "you", type: "human" }],
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

const configPath = "group.json";
const cfg = existsSync(configPath) ? loadConfig(configPath) : defaultConfig();
const history = new History(HISTORY_FILE);

/** Assigned immediately after the hub is built; the factory reads it lazily. */
let hub: Hub | null = null;

/**
 * Build the adapter for one roster member: `dsh` (DeepSeek Harness CLI),
 * `opencode`, and `codex` (fixture-tested, pending live verification) are
 * wired; everything else — unknown types — returns `null` and keeps the hub's
 * warn-degrade path (humans never warn).
 * Reads the live config through `hub.cfg`, so a panel reload swaps command
 * paths too, and funnels adapter notices into `hub.notice`.
 */
function adapterFor(member: Member): GroupAdapter | null {
  const liveCfg: GroupConfig = hub?.cfg ?? cfg;
  const onNotice = (text: string): void => {
    hub?.notice.push({ level: "warn", text });
  };
  switch (member.type) {
    case "codex":
      return new CodexAdapter({
        codex: liveCfg.commands.codex,
        onNotice,
      });
    case "dsh":
      return new DshAdapter({
        dsh: liveCfg.commands.dsh,
        dshArgs: liveCfg.commands.dshArgs,
        onNotice,
      });
    case "opencode":
      return new OpenCodeAdapter({
        baseUrl: liveCfg.opencode.baseUrl,
        auth: liveCfg.opencode.auth,
        model: liveCfg.opencode.model,
        members: liveCfg.members,
        fetchFn: fetch,
        onNotice,
      });
    default:
      return null;
  }
}

/** Initial roster adapters; the same factory feeds `Hub.reload`. */
const adapters: Record<string, GroupAdapter> = {};
for (const member of cfg.members) {
  const adapter = adapterFor(member);
  if (adapter) adapters[member.name] = adapter;
}

hub = new Hub(
  cfg,
  adapters,
  history,
  new RoundBudget(cfg.maxTurns),
  adapterFor,
);

runPanel(hub, configPath);
