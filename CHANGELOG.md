# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
  cross-agent chat within the budget, `/steer` interruption, member-window
  interjection routed as `you`, exhaustion notice, and `/history` restore
  after restart — all passed.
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
