import type { RoomInfo } from "../rooms.js";

/**
 * The group chat list.
 *
 * Purely presentational: the parent owns whichroom is active,so clicking
 * a row only reports the id — the switch itself happens through the same
 * `/api/room/:id/message` round-trip the composer uses.
 */
export function RoomSidebar({
  rooms,
  activeId,
  onSelect,
  onNew,
}: {
  rooms: RoomInfo[];
  activeId: string;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  return (
<nav className="sidebar">
      <div className="sidebar__title">
        群聊
        <button type="button" className="sidebar__new" onClick={onNew}>
          ＋ 新建
        </button>
      </div>
      {rooms.length === 0 && (
        <div className="messages__empty">还没有群聊</div>
      )}
      {rooms.map((room) => (
<div
          key={room.id}
          className={room.id === activeId ? "room room--active" : "room"}
onClick={() => onSelect(room.id)}
        >
<span className="room__name">{room.name}</span>
<span className="room__meta">
            {room.members}人 · {room.messages}条
</span>
        </div>
))}
    </nav>
  );
}
