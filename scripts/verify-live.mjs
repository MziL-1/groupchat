#!/usr/bin/env node
/**
 * Read-only smoke check against a RUNNING GroupChat (default
 * http://127.0.0.1:7311).
 *
 * Why a script and not a test: everything here needs a live server with
 * real rooms — the vitest suite deliberately starts its own instance on
 * port 0 with fake adapters. This one only reads: it fetches the page,
 * the bundle, and the room list, and posts `/help` (a command, so it
 * echoes text without appending to any history). Nothing is sent to an
 * agent, no message is written.
 *
 * Usage:
 *   node scripts/verify-live.mjs [baseUrl]
 *   GROUPCHAT_TOKEN=xxx node scripts/verify-live.mjs http://127.0.0.1:7311
 *
 * Exit code 1 when any check fails, so it can gate a release.
 */

const base = (process.argv[2] ?? "http://127.0.0.1:7311").replace(/\/+$/, "");
const token = process.env.GROUPCHAT_TOKEN ?? "";

/** Bearer header / query token, exactly like the browser client. */
function authHeaders() {
  return token === "" ? {} : { authorization: `Bearer ${token}` };
}

function withToken(path) {
  return token === "" ? path : `${path}?token=${encodeURIComponent(token)}`;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
}

async function main() {
  const root = await fetch(base + "/");
  check("/ serves the page", root.status === 200, `HTTP ${root.status}`);

  const bundle = await fetch(base + "/app.js").then((r) => r.text());
  const ui = {
    "message bubble": bundle.includes("msg__bubble"),
    "markdown table": bundle.includes("md-table"),
    "round badge": bundle.includes("msg__round"),
    "late badge": bundle.includes("迟到"),
    "desktop notification": bundle.includes("Notification"),
    "token bootstrap": bundle.includes("groupchat-token"),
  };
  for (const [name, ok] of Object.entries(ui)) {
    check(`bundle has ${name}`, ok, ok ? "" : "marker missing");
  }

  const state = await fetch(base + "/api/state", {
    headers: authHeaders(),
  }).then((r) => r.json());
  check(
    "rooms listed",
    Array.isArray(state.rooms) && state.rooms.length > 0,
    `${state.rooms?.length ?? 0} room(s)`,
  );

  const room = state.rooms?.[0];
  if (room) {
    const detail = await fetch(`${base}/api/room/${room.id}`, {
      headers: authHeaders(),
    }).then((r) => r.json());
    check(
      "room detail has roster + messages",
      Array.isArray(detail.members) && Array.isArray(detail.messages),
      `${detail.members?.length ?? 0} member(s), ${detail.messages?.length ?? 0} message(s)`,
    );

    const help = await fetch(withToken(`${base}/api/room/${room.id}/message`), {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ text: "/help" }),
    }).then((r) => r.json());
    const echo = String(help.echo ?? "");
    for (const command of [
      "/task",
      "/memory",
      "/queue",
      "/interrupt",
      "/answer",
      "/steer",
    ]) {
      check(`/help lists ${command}`, echo.includes(command), "");
    }
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? "✓" : "✗"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed against ${base}`,
  );
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`probe failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
