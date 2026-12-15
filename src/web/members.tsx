import type { RoomInfo } from "../rooms.js";
import { ModelSelect } from"./modelSelect.js";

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
  onModel,
}: {
  member: MemberInfo;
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
      <ModelSelect
        value={member.model}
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
  onAdd,
  onReload,
  onModel,
}: {
  detail: RoomDetail | null;
  onAdd: () => void;
  onReload: () => void;
  onModel: (name: string, ref: string) => void;
}) {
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
        <MemberRow key={member.name} member={member} onModel={onModel} />
      ))}
    </aside>
);
}
