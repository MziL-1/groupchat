import { useEffect, useState } from "react";
import { authHeaders } from"./api.js";

/** One rowof `GET /api/sessions` — an OpenCode window. */
export interface SessionEntry {
  id: string;
  title: string;
  directory: string;
  viewed: number;
}

/**
 * Load the service's sessions once per dialog.
 *
 * Hitting `/api/sessions` also fills the server-side cache that `/new`
 * and `/add` resolve their indices against,so what the picker shows and
 * what the command resolves are guaranteed to be the same list — a
 * re-fetch in between could re-sort and attach the wrong window.
 */
export function useSessions(): {
  list: SessionEntry[];
  error: string | null;
  loading: boolean;
} {
  const [list, setList] = useState<SessionEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const res = await fetch("/api/sessions", { headers: authHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as SessionEntry[];
        if (!dead) setList(Array.isArray(data) ? data : []);
      } catch (e) {
if (!dead) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!dead) setLoading(false);
      }
    })();
    return () => {
      dead = true;
    };
  }, []);

  return { list, error, loading };
}

/**
 * Dimmed overlay. Esc and a click on the backdrop both dismiss — the
 * dialogholds unsaved input, so there must always be a way out that does
 * not require themouse.
 */
export function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dialog__panel">
        <div className="dialog__head">
          <span className="dialog__title">{title}</span>
          <button
            type="button"
            className="dialog__close"
            aria-label="关闭"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Checkbox list of windows. Indices shown here are the ones `/add` takes. */
export function SessionPicker({
  list,
  loading,
  error,
  selected,
  onToggle,
}: {
  list: SessionEntry[];
  loading: boolean;
  error: string | null;
  selected: Set<string>;
  onToggle: (id: string) => void;
}) {
  if (error !== null) return<p className="dialog__error">拉取会话失败：{error}</p>;
  if (loading) return <p className="dialog__muted">加载中…</p>;
  if (list.length === 0) {
    return <p className="dialog__muted">这个服务上还没有任何会话</p>;
  }

  return (
    <ul className="picker">
      {list.map((session, index) => (
        <li key={session.id}>
          <label className="picker__row">
            <input
              type="checkbox"
              checked={selected.has(session.id)}
              onChange={() => onToggle(session.id)}
            />
            <span className="picker__index">{index + 1}</span>
            <span className="picker__title">{session.title || "（未命名）"}</span>
<span className="picker__dir">{session.directory}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/**1-based positions of the ticked sessions, in listorder. */
function indexOf(list: SessionEntry[], picked: Set<string>): number[] {
    const indices: number[] = [];
  list.forEach((session, index) => {
    if (picked.has(session.id)) indices.push(index + 1);
  });
  return indices;
}

function usePicker(): {
  list: SessionEntry[];
  loading: boolean;
  error: string | null;
  picked: Set<string>;
  toggle: (id: string) => void;
} {
  const { list, loading, error } = useSessions();
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const toggle = (id: string): void =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return { list, loading, error, picked, toggle };
}

/** `/new 群聊名 [序号…]` — nameis required, sessions are optional. */
export function NewRoomDialog({
  onSubmit,
  onClose,
}: {
  onSubmit: (line: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const { list, loading, error, picked, toggle } = usePicker();

  const send = async (): Promise<void> => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    const indices = indexOf(list, picked);
    const suffix = indices.length >0 ? ` ${indices.join(" ")}` : "";
    await onSubmit(`/new ${trimmed}${suffix}`);
    onClose();
  };

  return (
    <Dialog title="新建群聊" onClose={onClose}>
      <div className="dialog__body">
        <input
          className="dialog__name"
          placeholder="群聊名字"
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void send();
          }}
        />
        <p className="dialog__muted">选中要拉进这个群的窗口（可不选）：</p>
        <SessionPicker
          list={list}
          loading={loading}
          error={error}
          selected={picked}
          onToggle={toggle}
        />
      </div>
      <div className="dialog__actions">
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={name.trim() === ""}
          onClick={() => void send()}
        >
          创建
        </button>
      </div>
    </Dialog>
  );
}

/** `/add 序号` for the visible room, one command per ticked window. */
export function AddMemberDialog({
  roomName,
  onSubmit,
  onClose,
}: {
  roomName: string;
  onSubmit: (line: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const { list, loading, error, picked, toggle } = usePicker();
  const indices = indexOf(list, picked);

  const send = async (): Promise<void> => {
    // Sequential: each `/add` rewrites `group.json` and hot-reloads, so
    // parallel writes would race onthe same file.
    for (const index of indices) await onSubmit(`/add ${index}`);
    onClose();
  };

  return (
<Dialog title={`加入窗口 · ${roomName}`} onClose={onClose}>
      <div className="dialog__body">
        <p className="dialog__muted">选中要加入当前群聊的窗口：</p>
        <SessionPicker
          list={list}
          loading={loading}
          error={error}
          selected={picked}
          onToggle={toggle}
        />
      </div>
      <div className="dialog__actions">
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={indices.length === 0}
          onClick={() => void send()}
        >
          加入{indices.length > 0 ? ` ${indices.length} 个` : ""}
        </button>
      </div>
    </Dialog>
  );
}
