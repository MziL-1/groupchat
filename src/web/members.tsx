import { useEffect, useState } from "react";
import type { RoomInfo } from "../rooms.js";
import { authHeaders } from "./api.js";
import { formatMemberStatus, type MemberStatus } from "./memberStatus.js";
import { ModelSelect, type ModelEntry } from "./modelSelect.js";

interface Budget {
  used: number;
  max: number;
}

interface MemberInfo {
  name: string;
  type: string;
  sessionId: string | null;
  /** The OpenCode window's ownname, when it could be resolved. */
  sessionTitle: string | null;
  /** Workspace the window runs in — tells two same-titled sessions apart. */
  sessionDir: string | null;
  model: { providerID: string; modelID: string } | null;
}

export interface RoomDetail {
  id: string;
  name: string;
  members: MemberInfo[];
  pendingQuestion?: string | null;
  memberStatuses?: Record<string, MemberStatus>;
  budget: Budget;
  messages: Array<{
    id: string;
    from: string;
    text: string;
    kind: "human" |"agent";
  }>;
}

/** Onerow of the roster. Humans get no model or session line — they have neither. */
function MemberRow({
  member,
  models,
  status,
  onModel,
}: {
  member: MemberInfo;
  models: ModelEntry[] | null;
  status?: MemberStatus;
  onModel: (name: string, ref: string) => void;
}) {
  if (member.type === "human") {
return (
      <div className="member">
        <span className="member__name">{member.name}</span>
<span className="member__type">{member.type}</span>
      </div>
    );
  }

  return (
<div className="member">
      <span className="member__name">{member.name}</span>
<span className="member__type">{member.type}</span>
      {status !== undefined && (
        <span className="member__status">{formatMemberStatus(status)}</span>
      )}
      <ModelSelect
        value={member.model}
        models={models}
        onChange={(ref) => onModel(member.name, ref)}
      />
      <span
        className="member__session"
        title={member.sessionId ?? undefined}
      >
        {member.sessionId === null
          ? "会话 未建立"
          : `会话 ${member.sessionTitle ??"已建立"}`}
      </span>
      {member.sessionDir !== null && (
        <span className="member__dir">{member.sessionDir}</span>
      )}
    </div>
  );
}

/** The right-hand column: round budget plus the active room's roster. */
export function Members({
  detail,
  statuses,
  onAdd,
  onReload,
  onModel,
}: {
  detail: RoomDetail | null;
  /** One primary status per agent name; absent until the server pushes them. */
  statuses?: Record<string, MemberStatus>;
  onAdd: () => void;
  onReload: () => void;
  onModel: (name: string, ref: string) => void;
}) {
  const [models, setModels] = useState<ModelEntry[] | null>(null);

  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const load = async (): Promise<void> => {
      try {
        const res = await fetch("/api/models", { headers: authHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as ModelEntry[];
        if (!dead) setModels(Array.isArray(data) ? data : []);
      } catch {
        if (dead) return;
        attempts += 1;
        if (attempts < 4) {
          timer = setTimeout(() => void load(), 1500);
        } else {
          setModels([]);
        }
      }
    };
    void load();
    return () => {
      dead = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);

  if (detail === null) {
    return (
      <aside className="members">
        <div className="sidebar__title">成员</div>
<div className="member">加载中…</div>
      </aside>
    );
  }

  return (
    <aside className="members">
      <div className="sidebar__title">
        成员
        <button type="button" className="sidebar__new" onClick={onAdd}>
          ＋ 加入
        </button>
      </div>
      <div className="budget">
        轮次 <strong>{detail.budget.used}/{detail.budget.max}</strong>
        <button type="button" className="budget__reload" onClick={onReload}>
          重载
        </button>
      </div>
      {detail.members.map((member) => (
        <MemberRow
          key={member.name}
          member={member}
          models={models}
          status={statuses?.[member.name]}
          onModel={onModel}
        />
      ))}
    </aside>
);
}
