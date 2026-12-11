import { useCallback, useEffect, useRef, useState } from "react";
import { Box, render, useApp, useStdin } from "ink";
import { History, type GroupMessage } from "../history.js";
import type { Hub } from "../hub.js";
import type { SessionCache } from "../opencodeSessions.js";
import { PanelInput } from "./input.js";
import { MessageList, type PanelRow } from "./messageList.js";
import { StatusBar } from "./statusBar.js";
import { handleCommand } from "./commands.js";

/**
 * JSONL group history shared by the hub (writer) and the panel (reader):
 * `src/index.ts` builds its `History` on this path, `runPanel` builds a
 * second instance over the same file — `History` is stateless over the
 * file, so both sides see the same rows.
 */
export const HISTORY_FILE = "group-history.jsonl";

/** How often the panel re-reads history + notices for agent replies. */
const REFRESH_MS = 100;

function toRow(message: GroupMessage): PanelRow {
  return { kind: message.kind, from: message.from, text: message.text };
}

function noticeRow(notice: { text: string }): PanelRow {
  return { kind: "system", text: notice.text };
}

export interface AppProps {
  hub: Hub;
  configPath: string;
  history: History;
}

/**
 * The terminal panel: message flow (colored by kind), round-budget status
 * bar, `> ` input, slash commands.
 *
 * The message flow is an incremental view over two append-only sources:
 * the JSONL history file and `hub.notice`. Cursors track how much of each
 * has been shown; a 100ms poll picks up agent replies and notices created
 * by adapters, and every submit refreshes immediately so command output
 * lands in order: side-effect rows first, the command echo last.
 */
export function App({ hub, configPath, history }: AppProps) {
  const [rows, setRows] = useState<PanelRow[]>([]);
  const cursor = useRef({ messages: 0, notices: 0 });
  // Last `/sessions` listing, shared across keystrokes: `/add 序号` must
  // index exactly the list the human was shown, not a later re-sorted fetch.
  const sessions = useRef<SessionCache>({ list: [] });

  const refresh = useCallback(() => {
    const messages = history.all();
    const notices = hub.notice.slice(cursor.current.notices);
    const fresh = messages.slice(cursor.current.messages);
    cursor.current.messages = messages.length;
    cursor.current.notices += notices.length;
    const added = [...fresh.map(toRow), ...notices.map(noticeRow)];
    if (added.length > 0) {
      setRows((prev) => [...prev, ...added]);
    }
  }, [history, hub]);

  useEffect(() => {
    refresh(); // initial load: history written before the panel opened
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const handleSubmit = useCallback(
    (raw: string) => {
      const line = raw.trim();
      if (line === "") return;
      const echo: string | null | Promise<string> = handleCommand(line, {
        hub,
        configPath,
        history,
        sessions: sessions.current,
      });
      if (echo === null) {
        hub.humanSay(line);
        refresh();
      } else if (typeof echo === "string") {
        // rows from the command's side effects first, echo last
        refresh();
        setRows((prev) =>[...prev, { kind: "system", text: echo }]);
      } else {
        // `/sessions` awaits the network: renderits echo when it lands,
        // so the listing appears after its acknowledgment instead of
        // racing theflow.
        void echo.then((text) => {
          refresh();
          setRows((prev) => [...prev, { kind:"system", text }]);
        });
      }
    },
    [hub, configPath, history, sessions, refresh],
  );

  // Piped / non-TTY stdin: raw mode is unavailable (ink would throw in
  // useInput), so read line-buffered chunks directly — every complete line
  // is submitted through the same handler <PanelInput> uses. When the pipe
  // closes there is no more input possible: flush the last line, let React
  // render it, then exit (ink then writes its final frame).
  const { isRawModeSupported, stdin } = useStdin();
  const { exit, waitUntilRenderFlush } = useApp();

  // ink 的 Ctrl+C（exitOnCtrlC 默认 true）只卸载组件、不退出进程，raw
  // mode 又吞掉 SIGINT：不在卸载时停掉适配器，OpenCode 的 SSE 读取会
  // 挂住事件循环，shell 永远等不回来。EOF 路径已调用过 stopAll ——
  // Hub.stopAll 幂等，两次调用只会真正停一遍。
  useEffect(() => {
    return () => {
      void hub.stopAll();
    };
  }, [hub]);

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
        // 停掉各适配器（OpenCode 的 SSE 流会一直挂住事件循环，不关就
        // 永远退不出）——之后进程自然排空，以退出码 0 收尾。
        void hub.stopAll();
      });
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    return () => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
    };
  }, [isRawModeSupported, stdin, handleSubmit, exit, waitUntilRenderFlush]);

  const humanName =
    hub.cfg.members.find((member) => member.type === "human")?.name ?? "you";

  return (
    <Box flexDirection="column">
      <MessageList rows={rows} human={humanName} />
      <StatusBar hub={hub} />
      <PanelInput onSubmit={handleSubmit} />
    </Box>
  );
}

/** Start the interactive panel. Returns nothing — the process stays alive. */
export function runPanel(hub: Hub, configPath: string): void {
  render(
    <App hub={hub} configPath={configPath} history={new History(HISTORY_FILE)} />,
    // Piped output can't do cursor-redraw (ink would defer every frame until
    // unmount); debug mode writes each frame as it renders instead.
    { debug: !process.stdout.isTTY },
  );
}
