#!/usr/bin/env node
import { existsSync } from "node:fs";
import type { GroupAdapter } from "./adapters/adapter.js";
import { loadConfig, roomConfigView } from "./config.js";
import { adapterFor, type AdapterFactoryHooks } from "./factory.js";
import { historyFileFor, History } from "./history.js";
import { Hub } from "./hub.js";
import { Memory, memoryFileFor } from "./memory.js";
import { runPanel } from "./panel/app.js";
import { startWebServer, type WebServer } from "./web/server.js";
import { RoundBudget } from"./rounds.js";
import type { PanelEnv, RoomRuntime } from "./rooms.js";
import {
  DEFAULT_ROOM_ID,
  DEFAULT_ROOM_NAME,
  type AppConfig,
  type RoomConfig,
  type SharedConfig,
} from"./types.js";

/**
 * Defaults used when no `group.json` sits in the working directory, so
 * `groupchat`starts a solo room (`you`) out of the box — a roster with no
 * agent members, so the factory below builds no adapters for it.
 */
function defaultAppConfig(): AppConfig {
  return {
    rooms: [
      {
        id: DEFAULT_ROOM_ID,
        name: DEFAULT_ROOM_NAME,
        maxTurns: 5,
        contextHistoryCount: 10,
        members: [{ name: "you", type: "human" }],
      },
    ],
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

const configPath = "group.json";

/**
 * The live config. `let` so a panel `/reload` can publish a new one —
 * adapters built *after* the swap read the updated service/command
 * settings through `shared`.
 */
let app: AppConfig = existsSync(configPath)
  ? loadConfig(configPath)
  : defaultAppConfig();

/**
 * The settings every room shares: `adapterFor` only ever reads
 * `opencode` and `commands`, so one getter over the current `app` serves
 * all rooms and picks up a`/reload`.
 */
const shared = (): SharedConfig => ({
  opencode: app.opencode,
  commands: app.commands,
});

/**
 * Adapter notices belong to the room that owns the member, so each room
 * gets its own factory bound to its own hub. The hub is assigned right
 * after `new Hub(...)` returns; every adapter notice is emittedfrom
 * async work (a fetch, an event frame), so it cannot outrun that
 * assignment —and `Hub`'s own constructor warnings go to `hub.notice`
 * directly, never through this hook.
 */
function hooksFor(holder: { hub: Hub | null }): AdapterFactoryHooks {
  return {
    config: shared,
    notice: (text) => holder.hub?.notice.push({ level: "warn", text }),
    fetchFn: fetch,
  };
}

/**
 * Build one room's live runtime: its own history file, its own adapters
 *(one per member) and its own hub over them.
 */
function createRuntime(room: RoomConfig): RoomRuntime {
  const history = new History(historyFileFor(room.id));
  const holder: { hub: Hub | null } = { hub: null };
  const hooks = hooksFor(holder);

  /** Initial roster adapters; the same factory feeds `Hub.reload`. */
  const adapters: Record<string, GroupAdapter> = {};
  for (const member of room.members) {
    const adapter = adapterFor(member, hooks);
    if (adapter) adapters[member.name] = adapter;
  }

  const hub = new Hub(
    roomConfigView(room, app),
    adapters,
history,
    new RoundBudget(room.maxTurns),
    (member) => adapterFor(member, hooks),
    new Memory(memoryFileFor(room.id)),
  );
  holder.hub = hub;
  return { id: room.id, name: room.name, hub, history};
}

const runtimes: RoomRuntime[] = app.rooms.map(createRuntime);

/**
 * Held so `stopAll` can close it: ink's Ctrl+C unmounts the panel
 * without exiting the process, and the listening socket would otherwise
 * keep the loop alive forever — the panel would go darkbut the process
 * would never return to the shell.
 */
let webServer: WebServer | null = null;

const env: PanelEnv = {
  runtimes,
  initialRoomId: app.rooms[0]!.id,
  configPath,
  createRuntime,
  publishConfig: (next) => {
    app= next;
  },
  stopAll: () => {
    for (const runtime of runtimes) void runtime.hub.stopAll();
    void webServer?.close();
    webServer = null;
  },
};

/**
 * `--web` starts the browser front end next to the panel; `--no-tui`
 * starts it alone (background job, no terminal attached); `--port`
 * overrides thedefault 7311; `--host` widens the bind (default
 * `127.0.0.1`) and then REQUIRES `GROUPCHAT_TOKEN`, or the server
 * refuses to start — a wide bind without one would hand the network
 * the group's controls.
 */
const args = process.argv.slice(2);
const has = (flag: string): boolean => args.includes(flag);
const option = (name: string, fallback: string): string => {
    const index = args.indexOf(name);
  const value = args[index + 1];
  return index !== -1 && value !== undefined ? value : fallback;
};

const wantWeb = has("--web") || has("--no-tui");
const wantTui = !has("--no-tui");
let webStarted = false;

if (wantWeb) {
  try {
    webServer = await startWebServer({
      env,
      port: Number(option("--port", "7311")),
      host: option("--host", "127.0.0.1"),
      token: process.env.GROUPCHAT_TOKEN,
    });
    webStarted = true;
    // stderr: ink takes over stdout as soon as the panel renders.
    process.stderr.write(`Web UI: ${webServer.url}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Web UI failed to start: ${message}\n`);
  }
}

if (wantTui) runPanel(env);
// Nothing left holding the loop (no panel, no server) — fail loudly
// instead of exiting 0 with no UI at all.
if(!wantTui && !webStarted) process.exit(1);
