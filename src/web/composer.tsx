import { useMemo, useRef, useState } from "react";
import {
  applyMention,
  findMentionQuery,
  matchNames,
} from "./mention.js";

/**
 * The composer: Enter sends, Shift+Enter makes a newline — unless the
 * `@` picker is open, where Enter accepts the highlighted name instead.
 *
 * Deliberately a controlled textarea rather than an input — agent replies
 * are long, and pasting one back for reference needs line breaks.
 *
 * `roster` is the addressable audience: everyoneexcept the sender (a
 * human does not @ themselves), plus `all` for the broadcast shorthand.
 */
export function Composer({
  onSubmit,
  roster,
  answering,
}: {
  onSubmit: (text: string, images?: Array<{ name: string; mimeType: string; data: string }>) => void | Promise<unknown>;
  roster: string[];
  answering?: string | null;
}) {
  type Attachment = { name: string; mimeType: string; data: string; preview: string };
  const [value, setValue] = useState("");
  const [images, setImages] = useState<Attachment[]>([]);
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  const audience = useMemo(() => ["all", ...roster], [roster]);
const query = dismissed ? null : findMentionQuery(value, caret);
  const options = query === null ? [] : matchNames(query.prefix, audience);

  const sync = (next: string, nextCaret: number): void => {
    setValue(next);
    setCaret(nextCaret);
    setDismissed(false);
    setHighlight(0);
  };

  const send = (): void => {
    const text = value.trim();
    if (text === "" && images.length === 0) return;
    void onSubmit(text, images.map(({ name, mimeType, data }) => ({ name, mimeType, data })));
    sync("", 0);
    setImages([]);
    field.current?.focus();
  };

  const addFiles = (files: File[]): void => {
    for (const file of files) {
      if (!file.type.startsWith("image/")) continue;
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") return;
        setImages((prev) => [...prev, { name: file.name || "图片", mimeType: file.type, data: reader.result as string, preview: reader.result as string }]);
      };
      reader.readAsDataURL(file);
    }
  };
  const accept = (name: string): void => {
    if (query === null) return;
    const next = applyMention(value, query, caret, name);
    sync(next.text, next.caret);
    // Stay dismissed after picking: mid-sentence the old query still
// matches (prefix is now the full name), and an open list would eat
    // the Enter that should send. Typing resets this via sync.
    setDismissed(true);
    // Apply the caret the pure function chose: React resets iton render.
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const open = options.length > 0;
  // Clamp: the list can shrink under the highlight while typing.
  const active = open ? Math.min(highlight, options.length- 1) : 0;

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <div className="composer__field">
        {images.length > 0 && <div className="composer__attachments">
          {images.map((image, index) => <div className="composer__attachment" key={`${image.name}-${index}`}>
            <img src={image.preview} alt={image.name} />
            <button type="button" aria-label={`移除${image.name}`} onClick={() => setImages((prev) => prev.filter((_, i) => i !== index))}>×</button>
          </div>)}
        </div>}
        {open && (
          <div className="mention" role="listbox" aria-label="@补全">
            {options.map((name, index) => (
              <button
                type="button"
                key={name}
                role="option"
                aria-selected={index === active}
                className={
                  index === active
                    ? "mention__item mention__item--on"
                    : "mention__item"
                }
                // Keep the textarea focused so its onKeyDown still drives
                // the list while the mouse hovers.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => accept(name)}
              >
                <span className="mention__name">@{name}</span>
                {name === "all" && (
                  <span className="mention__hint">广播全员</span>
                )}
              </button>
            ))}
          </div>
        )}
<textarea
          ref={field}
          className="composer__input"
          value={value}
          placeholder={answering ? `回答 ${answering} 的问题…（Enter 发送，Shift+Enter 换行）` : "说点什么…（Enter 发送，Shift+Enter 换行）"}
          onChange={(event) =>
            sync(event.target.value, event.target.selectionStart)
          }
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.items).filter((item) => item.type.startsWith("image/")).map((item) => item.getAsFile()).filter((file): file is File => file !== null);
            if (files.length) { event.preventDefault(); addFiles(files); }
          }}
          onDragOver={(event) => { if (Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault(); }}
          onDrop={(event) => { const files = Array.from(event.dataTransfer.files).filter((file) => file.type.startsWith("image/")); if (files.length) { event.preventDefault(); addFiles(files); } }}
          onClick={(event) => setCaret(event.currentTarget.selectionStart)}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={(event) => {
            if (open) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setHighlight((active + 1) % options.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setHighlight(
                  (active - 1 + options.length) % options.length,
                );
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setDismissed(true);
                return;
              }
              if (
                (event.key === "Enter" && !event.shiftKey) ||
                event.key === "Tab"
              ) {
// Enter accepts rather than sends — sending while the
                // list is up would surprise anyone mid-@. Shift+Enter
                // still breaks the line, and Space is left alone: it is
                // how you keeptyping (`@a` must not snap to `all`),
                // and parseMentions accepts the name once a space
                // follows it.
                event.preventDefault();
                accept(options[active]!);
                return;
              }
            }
            if (event.key === "Enter"&& !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
        />
      </div>
      <input ref={picker} type="file" accept="image/*" multiple hidden onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
      <button type="button" className="composer__send" onClick={() => picker.current?.click()}>图片</button>
      <button
        className="composer__send"
        type="submit"
        disabled={value.trim() === "" && images.length === 0}
      >
        {answering ? "回答并发送" : "发送"}
      </button>
    </form>
  );
}
