#!/usr/bin/env node
import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { History } from "./history.js";
import { Hub } from "./hub.js";
import { HISTORY_FILE, runPanel } from "./panel/app.js";
import { RoundBudget } from "./rounds.js";
import type { GroupConfig } from "./types.js";

/**
 * Defaults used when no `group.json` sits in the working directory, so
 * `groupchat` starts a solo room (`you`) out of the box. Adapter-facing
 * fields are placeholders — no adapters are constructed until a config
 * file names members.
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
const hub = new Hub(cfg, {}, history, new RoundBudget(cfg.maxTurns));

runPanel(hub, configPath);
