import type { GroupAdapter } from "./adapters/adapter.js";
import { CodexAdapter } from "./adapters/codex.js";
import { DshAdapter } from "./adapters/dsh.js";
import { OpenCodeAdapter, type SseFactory } from "./adapters/opencode.js";
import type { Member, SharedConfig } from "./types.js";

/**
 * Injection points for the adapter factory: the live config (reads
 * `hub.cfg` after the hub exists, so a panel `/reload` swaps command
 * paths too), the notice sink (`hub.notice`), and the OpenCode transport
 * seams (tests inject fakes; production leaves them unset and gets the
 * real `fetch` plus the default SSE stream parser).
 */
export interface AdapterFactoryHooks {
  /** Service + CLI settings, shared by every room. */
  config(): SharedConfig;
  notice(text: string): void;
  fetchFn?: typeof fetch;
  sse?: SseFactory;
}

/**
 * Build the adapter for one roster member: `dsh` (DeepSeek Harness CLI),
 * `opencode`, and `codex` (fixture-tested, pending live verification) are
 * wired; everything else — unknown types — returns `null` and keeps the
 * hub's warn-degrade path (humans never warn).
 *
 * Each OpenCode adapter is scoped to ITS OWN member (`members: [member]`):
 * the adapter is per-member by design (one SSE subscription per member
 * adapter), so its roster lookup (`bySession`) and session bootstrap must
 * only ever cover that member. Handing every adapter the full roster would
 * route one reply event through every opencode adapter at once — double
 * history append, double budget charge, double delivery.
 */
export function adapterFor(
  member: Member,
  hooks: AdapterFactoryHooks,
): GroupAdapter | null {
    const liveCfg: SharedConfig = hooks.config();
  const onNotice = (text: string): void => hooks.notice(text);
  switch (member.type) {
    case "codex":
      return new CodexAdapter({
        codex: liveCfg.commands.codex,
        onNotice,
      });
    case "dsh":
      return new DshAdapter({
        dsh: liveCfg.commands.dsh,
        dshArgs: liveCfg.commands.dshArgs,
        onNotice,
      });
    case "opencode":
      return new OpenCodeAdapter({
        baseUrl: liveCfg.opencode.baseUrl,
        auth: liveCfg.opencode.auth,
        model: liveCfg.opencode.model,
        members: [member], // scoped to THIS member — see doc comment above
        fetchFn: hooks.fetchFn ?? fetch,
        ...(hooks.sse ? { sse: hooks.sse } : {}),
        onNotice,
      });
    default:
      return null;
  }
}
