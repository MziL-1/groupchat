import { roomView, summarize } from "./config.js";
import type{ History } from "./history.js";
import type { Hub } from "./hub.js";
import type { AppConfig, RoomConfig } from "./types.js";

/**
 * One room's live state: its own `Hub` (round budget + one adapter per
 * member) and its own `History` file.
 *
 * Rooms run *concurrently*, not on demand. An adapter only records a
 * reply it sees on the service's event stream, so a room whose adapters
 * were torn down while you looked elsewhere would silently miss whatever
 * happened — its history file would have a hole. Keeping every room live
 * costs oneevent subscription per member (a member belongs to exactly
 * one room), which is what a single all-in-one room cost before the
 * split.
 */
export interface RoomRuntime {
  id: string;
  name: string;
  hub: Hub;
  history: History;
}

/** One room as a listing shows it — noadapters, just identity and size. */
export interface RoomInfo {
  id: string;
  name: string;
  members: number;
  messages: number;
}

/**
 * Everything the *process* offers a UI: the live rooms, how to build
 * another one, and how to publish a reloaded config.
 *
 * Shared by the ink panel and the web server so both seethe same
 * `RoomRuntime[]` — a room created in one UI shows up in the other.
 *
 * `runtimes` is mutable (`/new` pushes onto it) but its identity is
 * stable, so a room switch never looks like "the room set changed".
 */
export interface PanelEnv {
  runtimes: RoomRuntime[];
  initialRoomId: string;
  configPath: string;
  /** Build the hub + adapters + history file for an already-persisted room. */
  createRuntime(room: RoomConfig): RoomRuntime;
  /** Publish a reloaded config so adapters built later read the new settings. */
  publishConfig(app: AppConfig): void;
  /** Stop every room's adapters — called on exit, never on a room switch. */
  stopAll(): void;
}

/**
 * The room set can change underneath a UI: `/reload` may add,remove or
 * rename rooms, `/new` adds one. Both UIs need the same reconciliation,
 * so itlives here rather than inside a React component.
 *
 * Returns which rooms disappeared instead of deciding what the viewer
 * should do about it — "the active room vanished" is a per-view concern
 * (the panelremounts; a browser tab navigates).
 */
export function reconcile(env: PanelEnv, next: AppConfig): {
  summary: string;
  removed: string[];
} {
  env.publishConfig(next);
  const keep = new Set(next.rooms.map((room) => room.id));
  const removed: string[] = [];

  for (let i = env.runtimes.length - 1; i >= 0; i--) {
    const runtime = env.runtimes[i]!;
    if (keep.has(runtime.id)) continue;
    void runtime.hub.stopAll();
    removed.push(runtime.id);
    env.runtimes.splice(i, 1);
  }

  let created = 0;
for (const room of next.rooms) {
    const runtime = env.runtimes.find((r) => r.id === room.id);
    if (runtime) {
      runtime.name = room.name;
      runtime.hub.reload(roomView(next, room.id));
    } else {
      env.runtimes.push(env.createRuntime(room));
      created++;
    }
  }

  return {
    summary:
      created > 0 ? `${summarize(next)} · 新建 ${created} 个`: summarize(next),
    removed,
  };
}

/**
 * What a UI's slash commands can do to the room set.
 *
 * The UI owns the array and its own active-room state; commands only ask
 * it to navigate or reconcile, so `handleCommand` stays testable without
 * a terminal or a browser.
 */
export interface RoomNav {
  /** Every live room, in config order. */
  runtimes: RoomRuntime[];
  /**
   * The room that owns the status bar and receives what you type.
   *
   * Read through a function, not a field: a command that switches rooms
   * must beable to observe *its own* switch before React has re-rendered,
   * and the panel uses exactly that to carry the command's echo across the
   * remount. Theweb server uses it the same way — to report the new
   * `roomId` back to the client that asked for the switch.
   */
  currentId(): string;
  /** Switch the visible room. */
  go(id: string): void;
  /**
   * Register a room that `/new` has already persisted, build itsruntime
   * and switch to it.
   */
  open(room: RoomConfig): void;
  /**
   * Reconcile every runtime against a freshly loaded config — the room
   * half of `/reload`. Returns the echo.
   */
  apply(app: AppConfig): string;
}

/**
 * Build the `RoomNav` thatboth UIs hand to `handleCommand`.
 *
 * The two views differ in exactly ONE thing: where "the room I am
 * looking at" lives — the panel keeps it in a ref that React re-renders
 * from, the web server keeps it in a per-request local. That difference
 * is injected (`currentId` + `go`) rather than unified, so neither
 * view's switching semantics get quietly rewritten by a refactor.
 *
 * Everything else is sharedbecause it has to stay identical:
 *  - `open` builds the runtime and switches to it (a `/new` that created
 *    a room must showit immediately in both UIs);
 *  - `apply` reconciles the whole room set and, when the room on screen
 *    was removed, jumps to the first survivor.The panel needs that jump
 *    to travel through `pendingEcho` (the switch remounts `<App>` and
 *    would otherwise swallow the command's echo); the web server reads
 *    the newid from its own `switched()` closure — same behavior,
 *    different carrier.
 *
 * `currentId()` at `apply` time is the room the command ran against in
 * both views(the panel's visible room, the server's `switchedTo`, which
 * still equals the URL's room because one request runs one command), so
 * the check reads the same in both.
 */
export function createRoomNav(
  env: PanelEnv,
  currentId: () => string,
  go: (id: string) => void,
): RoomNav {
  return {
    runtimes: env.runtimes,
    currentId,
    go,
    open: (room) => {
      env.runtimes.push(env.createRuntime(room));
      go(room.id);
    },
    apply: (app) => {
      const { summary, removed } = reconcile(env, app);
      if (removed.includes(currentId())) {
        const first = env.runtimes[0];
        if (first) go(first.id);
      }
      return summary;
    },
  };
}
