# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Group chats** — `group.json` now holds a `rooms` array, and each room
  owns its roster, `maxTurns`, `contextHistoryCount` **and its own history
file**, so nothing said in one room can reach another room's envelope.
  `/rooms` lists them(the visible one marked `*`), `/new 群聊名 [序号…]`
  creates one from `/sessions` indices and switches to it, and
  `/switch 群聊名|序号` moves between them; the status bar names the room
  you are in.

  One OpenCode session belongs to exactly one room — a session carries a
single conversation, so sharing it would make the isolation fictional
  and each room's adapter would bill the same reply into both histories;
  `loadConfig` and `/add` both reject a session another room owns and
  name the room that has it. Every room stays live in the background (one
event subscription per member), because a room torn down while you
  looked elsewhere would silently miss replies and leave a hole in its
  history. A flat, pre-split config still loads: it migrates in memory
  into a single `默认` room that keeps using `group-history.jsonl`, so
  existingconversations are untouched until a command writes the file.


- **Input cursor** — the `> ` prompt now renders a blinking inverse-video
  block at the caret, so what you type is visible instead of an invisible
  append. The editor is append-only (no arrow keys), so the block always
  sits at the end of the value; it stays lit when stdin is piped, where
  there is no raw mode to blink from and nothing is being typed anyway.
- **`/sessions` and `/add`** — attach OpenCode windows you already have open
  instead of letting the hub create a dedicated session for each member.
  `/sessions` lists the configured service's sessions (title · workspace ·
  last active, most recent 20) and `/add 序号|ses_id [名字]` joins one to the
  roster, persisting it to `group.json` and hot-reloading so the member keeps
  its own workspace, history and model. The index resolves against the list
  that was displayed (a re-fetch could re-sort and attach the wrong window);
  names default to a title/workspace slug restricted to the `@mention`
  alphabet, and a session already on the roster is rejected before any write.

### Fixed

- Typing directly into a member's OpenCode window without `@` no longer
  bounces back into that session: the line still counts as the human's
  group speech (history + panel, `to` names the member it was said to)
  but is delivered to nobody, so your own message no longer shows up
  twice in the window you typed it in. An explicit `@` keeps the normal
  addressing rules, and panel/web speech still broadcasts to the roster.
- OpenCode adapters are now scoped to their own member: with two or more
  `opencode` members a reply no longer routes (and charges the budget)
  twice, and session bootstrap cannot race itself into orphan sessions.
- The OpenCode SSE stream reconnects with exponential backoff after a drop
  (one notice per outage), so members can no longer go permanently deaf.
- The panel stops all adapters on unmount (ink's Ctrl+C exit path), not
  only on stdin EOF; `stopAll` is idempotent.
- `/reload` keeps member `sessionId`s for the rest of the run, applies a
  changed `maxTurns` to the round budget, and swaps the adapter of a
  member whose `type` changed.
- Bare CLI names (`codex`, `dsh`) launch on Windows: non-absolute
  invocations route through `cmd.exe` so PATHEXT resolves npm's `.cmd`
  shims instead of failing with ENOENT.
- Messages addressing the human (`@you …`) highlight in the panel, as the
  design spec decided.
- `opencode.auth: {}` no longer sends an empty `Basic` header; `maxTurns`
  and `contextHistoryCount` are validated (positive / non-negative
  integers) at load.
- `group.example.json` documents `opencode.model` (`providerID` /
  `modelID`); the CHANGELOG smoke claim now distinguishes verified
  service-side paths from pending manual UI checks.

## [0.1.0] - 2026-11-12

Initial release — v1 scope (Tasks 1–11): a single-process group-chat hub where
multiple AI agents and a human talk together in one terminal room.

### Added

- **Config loader** (`group.json`): roster, `maxTurns`, `contextHistoryCount`,
  `opencode.*` and `commands.*`, validated with defaults (`maxTurns` 5,
  context history 10, OpenCode `http://127.0.0.1:4096`, `codex`/dsh command
  paths); unknown member types rejected with a clear error.
- **JSONL group history** (`group-history.jsonl`): append-only room memory
  restored across restarts; corrupt lines are skipped, never fatal.
- **@mention addressing + message envelope**: exact roster matching (code
  blocks excluded, `@all` broadcast, no prefix collisions), envelope carries
  the recent history plus the fixed group rules.
- **Turn budget**: one human broadcast opens a round; agent-to-agent `@`
  deliveries capped at `maxTurns` (default 5), exhaustion shows
  `⏸ 轮次用完，等你发言` until the human speaks again; `/steer` never
  consumes budget.
- **Hub core**: roster routing, system notices, warn-degrade for members
  without adapters (e.g. codex), `/reload` hot-swap of config and adapters.
- **OpenCode adapter**: SSE event subscription with reconnect dedupe and
  single-fire reply capture, hub-created dedicated member sessions, prompt
  injection tagged `metadata.groupchat`, `queue`/`steer` delivery, optional
  HTTP Basic auth and session model pinning.
- **Terminal panel (ink)**: message flow, status bar, input box, and the
  commands `/help` `/status` `/members` `/history [n]` `/reload`
  `/steer @x …`, plus plain-text and `@all` broadcasting; clean exit on
  stdin EOF.
- **DeepSeek Harness (dsh) adapter**: `dsh headless --json
  --session-id … --approval-policy never` with the envelope on stdin,
  NDJSON event parsing, session-id capture/reuse, timeout protection that
  kills the whole process tree.
- **Codex adapter**: `codex exec --json [resume <sid>] …` — implemented and
  fixture-tested; live verification marked `[BLOCKED]` until the free quota
  is restored.
- **Real-machine end-to-end smoke run** (OpenCode + dsh + you): panel boot,
  cross-agent chat within the budget, `/steer` interruption, exhaustion
  notice, and `/history` restore after restart verified on the service side
  by the automated harness; member-window interjection verified through its
  service-side path only — the manual UI steps (typing in the OpenCode
  client, TTY input feel, Ctrl+C exit) remain pending user verification
  (see `scripts/smoke.md`).
- **Open-source packaging**: full README, copyable `group.example.json`,
  this changelog, and `npm pack` verification of the `groupchat` bin.

### Fixed

- Real-machine SSE frames nest payloads under `data`; events are now read
  with inner-first, root-level fallback, and in-flight message replays after
  a reconnect are deduplicated.
- dsh envelope is delivered via stdin (avoids cmd.exe newline truncation);
  timeouts kill the process tree so no grandchild orphans survive.
- The panel stops all adapters on stdin EOF, so the process exits cleanly
  (exit code 0) instead of hanging on the SSE stream; member session model
  pinning uses the persistent model API.
