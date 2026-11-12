#!/usr/bin/env node
import { existsSync } from "node:fs";
import type { GroupAdapter } from "./adapters/adapter.js";
import { loadConfig } from "./config.js";
import { adapterFor, type AdapterFactoryHooks } from "./factory.js";
import { History } from "./history.js";
import { Hub } from "./hub.js";
import { HISTORY_FILE, runPanel } from "./panel/app.js";
import { RoundBudget } from "./rounds.js";
import type { GroupConfig } from "./types.js";

/**
 * Defaults used when no `group.json` sits in the working directory, so
 * `groupchat` starts a solo room (`you`) out of the box — a roster with no
 * agent members, so the factory below builds no adapters for it.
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

/** Assigned immediately after the hub is built; the hooks read it lazily. */
let hub: Hub | null = null;

/**
 * Factory hooks: the live config through `hub.cfg` (so a panel reload
 * swaps command paths too) and adapter notices into `hub.notice`.
 * Shared by the initial roster loop and `Hub.reload`'s factory param.
 */
const hooks: AdapterFactoryHooks = {
  config: () => hub?.cfg ?? cfg,
  notice: (text) => {
    hub?.notice.push({ level: "warn", text });
  },
  fetchFn: fetch,
};

/** Initial roster adapters; the same factory feeds `Hub.reload`. */
const adapters: Record<string, GroupAdapter> = {};
for (const member of cfg.members) {
  const adapter = adapterFor(member, hooks);
  if (adapter) adapters[member.name] = adapter;
}

hub = new Hub(
  cfg,
  adapters,
  history,
  new RoundBudget(cfg.maxTurns),
  (member) => adapterFor(member, hooks),
);

runPanel(hub, configPath);
