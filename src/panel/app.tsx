import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, render, useApp, useStdin } from "ink";
import { History, type GroupMessage } from "../history.js";
import type { Hub } from "../hub.js";
import type { SessionCache } from "../opencodeSessions.js";
import { createRoomNav, type PanelEnv, type RoomNav } from "../rooms.js";
import { PanelInput } from "./input.js";
import { MessageList, type PanelRow } from "./messageList.js";
import { StatusBar } from "./statusBar.js";
import { handleCommand } from "./commands.js";

/** How often the panel re-reads history + notices for agent replies. */
const REFRESH_MS = 100;


function toRow(message: GroupMessage): PanelRow {
  return {
    kind: message.kind,
    from: message.from,
    text: message.text,
    round: message.round,
    late: message.late,
  };
}

function noticeRow(notice: { text: string }): PanelRow {
  return { kind: "system", text: notice.text };
}

interface RootProps {
  env: PanelEnv;
}

/**
 * Owns the room set and which one is visible.
 *
 * Thevisible room is a `key` on `<App>`, so switching remounts it: rows
 * and cursors start empty and re-read that room's history file, which is
 * the singlesource of truth for what the room has said. The cost is that
 * a command echo produced*by* the switch would be born on the instance
 * that is going away, so it travels through `pendingEcho` and is appended
 * by the incominginstance instead of being lost.
 */
export function Root({ env }: RootProps) {
  const [activeId, setActiveId] = useState(env.initialRoomId);
  /**
   * Synchronous mirror of `activeId`. React state updates are queued, so
   * a command that switches rooms needs to observe its own switch before
   * the re-render — otherwise it cannot tell the echo belongs to the new
   * room.
   */
  const activeRef = useRef(env.initialRoomId);
  const pendingEcho = useRef<Promise<string> | null>(null);
  // Last `/sessions` listing: `/add 序号` and `/new 序号` mustindex
  // exactly the list the human saw. Survives room switches.
  const sessions = useRef<SessionCache>({ list: [] });

  const go = useCallback((id: string) => {
    activeRef.current = id;
    setActiveId(id);
  }, []);

  /**
   * The room set the slash commands navigate through.
   *
   * `createRoomNav` owns what must stay identical to the web server's
   * copy (open = build + switch, apply = reconcile + jump to the first
   * survivor when the room on screen vanished — the jump is what lets the
   * echo survive the remount through `pendingEcho`). Only the "which room
   * am I looking at" state is injected: the ref React re-renders from.
   */
  const nav: RoomNav = useMemo(
    () => createRoomNav(env, () => activeRef.current, go),
    [env, go],
  );

  // ink's Ctrl+C unmounts the tree without exiting the process, and raw
  // mode swallows SIGINT: without thisthe OpenCode SSE reads hold the
  // event loop forever. It lives on the ROOT, not on<App>, because <App>
  // remounts on every room switch — stoppingthere would silently deafen
  // the room you just left.
  useEffect(() => {
return () => env.stopAll();
  }, [env]);

  return (
    <App
      key={activeId}
      env={env}
      nav={nav}
      activeId={activeId}
      pendingEcho={pendingEcho}
      sessions={sessions.current}
    />
  );
}

export interface AppProps {
  env: PanelEnv;
  nav: RoomNav;
  activeId: string;
  pendingEcho: {current: Promise<string> | null };
  sessions: SessionCache;
}

/**
 * The terminal panel forONE room: message flow (colored by kind), round
 * budget + room name in the status bar, `> ` input, slash commands.
 *
 * The message flow is an incremental view over two append-only sources:
 * the room's JSONL history file and its `hub.notice`. Cursors track how
 * much of each has been shown; a 100ms poll picks up agent replies and
 * notices created by adapters, and every submit refreshes immediately so
 * command output lands in order: side-effect rows first, the echo last.
 */
export function App({ env, nav, activeId, pendingEcho, sessions }: AppProps) {
  const room =
    env.runtimes.find((r) => r.id === activeId) ?? env.runtimes[0]!;
  const hub: Hub = room.hub;
  const history: History = room.history;

  const [rows, setRows] = useState<PanelRow[]>([]);
  const cursor = useRef({ messages: 0, notices: 0 });

  const refresh =useCallback(() => {
    const messages = history.all();
    const notices = hub.noticesAfter(cursor.current.notices);
    const fresh = messages.slice(cursor.current.messages);
    cursor.current.messages = messages.length;
    cursor.current.notices = hub.noticeEnd;
    const added = [...fresh.map(toRow), ...notices.map(noticeRow)];
    if (added.length> 0) {
      setRows((prev) => [...prev, ...added]);
    }
  }, [history, hub]);

  useEffect(() => {
    refresh(); // initial load: history written before this room was opened
    // An echo produced by the command that switched ushere was written
    // by the outgoing instance; replay it once the fresh rows are in.
    const echo= pendingEcho.current;
    if (echo) {
      pendingEcho.current = null;
      void echo.then((text) =>
        setRows((prev) => [...prev, { kind: "system", text }]),
      );
    }
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh, pendingEcho]);

  const handleSubmit = useCallback(
    (raw: string) => {
      const line = raw.trim();
      if (line === "") return;
      const before = nav.currentId();
      const result: string | null | Promise<string> = handleCommand(line, {
        hub,
        configPath: env.configPath,
        history,
        sessions,
        roomNav: nav,
      });

      if (result === null) {
        hub.humanSay(line);
        refresh();
        return;
      }

      const show = (text: string) => {
        // rows from the command's side effects first, echo last
        refresh();
        setRows((prev) => [...prev, { kind: "system", text }]);
      };
      // A switchremounts this component, so anything appended here would
      // be thrown away with it —hand the echo to the incoming instance.
      const park = (text: string) => {
        pendingEcho.current = Promise.resolve(text);
      };
      const after= (text: string) =>
        nav.currentId() === before ? show(text) : park(text);

      if (typeof result === "string") after(result);
      else void result.then(after);
    },
    [hub, env.configPath, history, sessions, nav, refresh, pendingEcho],
  );

  // Piped / non-TTY stdin: raw mode is unavailable (ink would throw in
  // useInput), so read line-buffered chunks directly — every complete line
  // is submitted through the same handler <PanelInput> uses. When the pipe
  // closes there is no more input possible: flush the last line, let React
  // render it, thenexit (ink then writes its final frame).
  const { isRawModeSupported, stdin } = useStdin();
  const { exit, waitUntilRenderFlush } = useApp();

  useEffect(() => {
    if (isRawModeSupported) return;
    let pending = "";
    const flush = (line: string) => {
      if (line.trim() !== "") handleSubmit(line);
    };
    const onData = (chunk: string | Buffer) => {
      pending += chunk.toString();
      const lines = pending.split(/\r\n|\r|\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) flush(line);
    };
    const onEnd = () => {
      flush(pending);
      pending = "";
      void waitUntilRenderFlush().then(() => {
        exit();
        // Stop every room's adapters (OpenCode's SSE streams hold the
        // event loop, so the process wouldnever drain) — then it exits
        // naturally with code 0.
        env.stopAll();
      });
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    return () => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
    };
  }, [
    isRawModeSupported,
    stdin,
    handleSubmit,
    exit,
    waitUntilRenderFlush,
    env,
  ]);

  const humanName =
    hub.cfg.members.find((member) => member.type === "human")?.name ?? "you";

  return (
    <Box flexDirection="column">
      <MessageList rows={rows} human={humanName} />
      <StatusBar hub={hub} room={room.name} />
      <PanelInput onSubmit={handleSubmit} />
    </Box>
  );
}

/** Start the interactive panel. Returns nothing — the process stays alive. */
export function runPanel(env: PanelEnv): void {
  render(<Root env={env} />, {
    // Piped output can't do cursor-redraw (ink would defer every frame
    // until unmount); debug mode writes each frame as it renders instead.
    debug: !process.stdout.isTTY,
  });
}
