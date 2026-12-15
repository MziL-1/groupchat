import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot }from "react-dom/client";
import type { RoomInfo } from "../rooms.js";
import { request, reason, succeeded, authToken, type SubmitResult } from "./api.js";
import { Composer} from "./composer.js";
import { AddMemberDialog, NewRoomDialog } from "./dialogs.js";
import { MessageList, type Row } from "./messageList.js";
import{ Members, type RoomDetail } from "./members.js";
import { RoomSidebar } from "./rooms.js";

interface State {
  rooms: RoomInfo[];
  initialRoomId: string;
}

/** Last room this browser lookedat, so a reload doesn't bounce you back. */
const ROOM_KEY = "groupchat.room";

/**
 * Desktop notice for an agent reply that arrived while the tab is hidden
 * (batch 2, "加完成通知"): the human can walk away and get pinged instead
 * of staring at the page. Permission is requested from a real user gesture
 * (the first send), never on load.
 */
function notifyAgentReply(row: { from: string; text: string }): void {
  if (typeof Notification === "undefined") return;
  if (!document.hidden || Notification.permission !== "granted") return;
  const body = row.text.replace(/\s+/g, " ").trim().slice(0, 120);
  try {
    new Notification(`${row.from} 回复了`, { body });
  } catch {
    /* a browser that refuses the constructor just skips the toast */
  }
}

/** How close to the bottom counts as "still following the conversation". */
const STICKY_PX = 60;

function toRow(message: {
  id: string;
  from: string;
    text: string;
  kind: "human" | "agent";
  ts?: number;
  round?: number | null;
  late?: boolean;
}): Row {
  return {
    id: message.id,
    kind: message.kind,
    from: message.from,
    text: message.text,
    ts: message.ts,
    round: message.round,
    late: message.late,
  };
}

function App() {
  const [rooms,setRooms] = useState<RoomInfo[]>([]);
  const [activeId, setActiveId] = useState("");
  const [detail, setDetail] = useState<RoomDetail | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | "new" | "add">(null);
  /**
   * Live rows that arrive while the room's history is still being fetched.
   * Dropping them would lose messages; merging them after the factwould
   * duplicate the ones the fetch already carried, so they wait here.
   */
  const incoming = useRef<Row[]>([]);
  const loading = useRef(false);
  const activeRef = useRef("");
  const detailRef = useRef<RoomDetail | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  /** Latest rows for the SSE handler, so it can dedupe/notify without re-subscribing. */
  const rowsRef = useRef<Row[]>([]);
  rowsRef.current = rows;
  const [following, setFollowing] = useState(true);
  activeRef.current = activeId;
  detailRef.current = detail;

  const fetchDetail = useCallback(async(roomId: string): Promise<RoomDetail> => {
    return request<RoomDetail>(`/api/room/${encodeURIComponent(roomId)}`);
  }, []);

  // Boot: room list first, then whichever room we last had open.
  useEffect(()=> {
    let dead = false;
    (async () => {
      try {
        const state = await request<State>("/api/state");
        if (dead) return;
        setRooms(state.rooms);
        const remembered = localStorage.getItem(ROOM_KEY);
        const pick =
          state.rooms.find((room) => room.id === remembered)?.id ??
          state.initialRoomId ??
          state.rooms[0]?.id ??
          "";
        setActiveId(pick);
      } catch (e) {
        if (!dead) setError(reason(e));
      }
    })();
    return () =>{
      dead = true;
    };
  }, []);

  // One event stream for the process; EventSource reconnects on its own.
  useEffect(() => {
    // Wide binds guard/api with a token; an EventSource cannot set
    // headers, so it rides in the query string (read once from ?token=).
    const token = authToken();
    const source = new EventSource(
      token === null
        ? "/api/events"
        : `/api/events?token=${encodeURIComponent(token)}`,
    );
    source.onmessage = (event) => {
      const payload = JSON.parse(event.data) as {
        type: string;
        roomId?: string;
                rows?: Array<{ id: string; from: string; text: string; kind: "human" | "agent"; ts?: number; round?: number | null; late?: boolean }>;
        notices?: Array<{ text: string }>;
rooms?: RoomInfo[];
      };

      if (payload.type === "rooms") {
        if (payload.rooms) setRooms(payload.rooms);
        // Roster may have changed (`/add`, `/new`, `/reload`) — refresh the
        // member cards. Rare enough thatan extra GET per event is free.
        const id = activeRef.current;
        if (id !== "") {
          void fetchDetail(id)
            .then(setDetail)
            .catch(() => undefined);
        }
        return;
      }
      if (payload.roomId !== activeRef.current) return;

      if (payload.type === "rows"&& payload.rows) {
        const fresh = payload.rows;
        const seen = new Set(rowsRef.current.map((row) => row.id));
        const added = fresh.filter((m) => !seen.has(m.id));
        for (const m of added) {
          if (m.kind === "agent") notifyAgentReply(m);
        }
        setRows((prev) =>{
          const have = new Set(prev.map((row) => row.id));
          const freshAdded = fresh.filter((m) => !have.has(m.id)).map(toRow);
          return freshAdded.length === 0 ? prev : [...prev, ...freshAdded];
        });
        return;
      }

      if (payload.type === "notice" && payload.notices) {
        setRows((prev) => [
          ...prev,
          ...payload.notices!.map((n) => ({
            kind: "system"as const,
            text: n.text,
            ts: Date.now(),
          })),
        ]);
      }
    };
    source.onerror = () => {
      /* EventSource retries by itself */
    };
    return () => source.close();
  }, [fetchDetail]);

  // Switching rooms: clear the view, fetch that room's history, then fold
  // in anything the stream delivered while the fetch was in flight.
  useEffect(() => {
    if (activeId ==="") return;
    let dead = false;
    loading.current = true;
    incoming.current = [];
    setRows([]);
    setDetail(null);
    (async () => {
      try {
        const next = await fetchDetail(activeId);
        if (dead) return;
        const fetched = next.messages.map(toRow);
        const seen = new Set(fetched.map((row) => row.id));
        setRows([...fetched, ...incoming.current.filter((r) => !seen.has(r.id))]);
        setDetail(next);
        localStorage.setItem(ROOM_KEY, activeId);
      } catch (e) {
        if (!dead) setError(reason(e));
      } finally {
        if (!dead) loading.current = false;
      }
    })();
    return () => {
      dead = true;
    };
  }, [activeId, fetchDetail]);

  /**
   * Follow the conversation only while the reader is already at the
   * bottom. Scrolling up to reread must not be yanked back down — that is
   * the whole point of having history on screen.
   */
  const onScroll = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    const distance =node.scrollHeight - node.scrollTop - node.clientHeight;
    setFollowing(distance <= STICKY_PX);
  }, []);

  const jumpToLatest = useCallback(() => {
    const node = scroller.current;
    if (node) node.scrollTop = node.scrollHeight;
    setFollowing(true);
  }, []);

  useEffect(()=> {
    if (following) jumpToLatest();
  }, [rows, following, jumpToLatest]);

  const submit = useCallback(
    async (text: string): Promise<SubmitResult> => {
      // A real user gesture (send) is the only safe time to ask for the
      // desktop-notification permission.
      if (
        typeof Notification !== "undefined" &&
        Notification.permission === "default"
      ) {
        void Notification.requestPermission();
      }
      const roomId= activeRef.current;
      if (roomId === "") return { echo: null, ok: false };
      try {
        const result = await request<{ echo: string | null; roomId: string }>(
          `/api/room/${encodeURIComponent(roomId)}/message`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text }),
          },
        );
        if (result.echo !== null) {
          setRows((prev) => [...prev, { kind:"system", text: result.echo! }]);
        }
        // `/switch` and `/new` move the server-side view; follow it.
        if(result.roomId !== roomId) setActiveId(result.roomId);
        return { echo: result.echo, ok: succeeded(result.echo) };
      } catch (e) {
        const message = `发送失败：${reason(e)}`;
                setRows((prev) => [
          ...prev,
          { kind: "system", text: message, ts: Date.now() },
        ]);
        return { echo: message, ok: false };
      }
    },
    [],
  );

  if (error !== null) {
    return (
      <div className="app">
        <p className="messages__empty">连不上服务：{error}</p>
</div>
    );
  }

    const human =
    detail?.members.find((member) => member.type === "human")?.name ?? "you";
  // Addressable audience for the @picker: everyone but the sender —
  // a human does not @ themselves — with `all` added by the composer.
  const roster =
    detail?.members
      .filter((member) =>member.name !== human)
      .map((member) => member.name) ?? [];

  return (
    <div className="app">
      <RoomSidebar
        rooms={rooms}
        activeId={activeId}
        onSelect={setActiveId}
        onNew={() => setDialog("new")}
      />
      <div className="chat">
        <div className="messages"ref={scroller} onScroll={onScroll}>
          <MessageList rows={rows} human={human} />
        </div>
        {!following && (
          <button type="button" className="chat__jump" onClick={jumpToLatest}>
            ↓ 回到最新
</button>
        )}
                <Composer onSubmit={submit} roster={roster} />
        <div className="composer__hint">
          普通发言广播全员 · @名字 定向 · / 开头走命令
        </div>
      </div>
      <Members
        detail={detail}
        onAdd={() => setDialog("add")}
        onReload={() => void submit("/reload")}
        onModel={(name: string, ref: string) =>
          void submit(`/model @${name} ${ref}`)
        }
      />

      {dialog === "new"&& (
        <NewRoomDialog
          onSubmit={submit}
          onClose={() =>setDialog(null)}
        />
      )}
      {dialog === "add"&& (
        <AddMemberDialog
          roomName={detail?.name ?? ""}
          onSubmit={submit}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
