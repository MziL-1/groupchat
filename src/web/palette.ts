/**
 * Per-member colors, Slack-style.
 *
 * Every roster namegets one fixed hue so a multi-agent room reads at a
 * glance: you can tellwho is talking before you read the name. Colors
 * are picked from a curated list ratherthan a hue wheel — each `fg`
 * passes contrast on the light theme's near-white surfaces, and each
 * `bg` is the matching tint used behind avatars.
 */

export interface MemberColor {
  /**Text color for the name and avatar glyph. */
  fg: string;
  /** Tint behind the avatar. */
  bg: string;
}

const PALETTE: readonly MemberColor[] = [
  { fg: "#1d4ed8", bg: "#dbeafe" },
  { fg: "#6d28d9", bg: "#ede9fe" },
  { fg: "#a21caf", bg: "#fce7f3" },
  { fg: "#be123c", bg: "#ffe4e6" },
  {fg: "#c2410c", bg: "#ffedd5"},
  { fg: "#a16207", bg: "#fef3c7"},
  { fg: "#15803d", bg: "#dcfce7" },
  { fg: "#0f766e", bg: "#ccfbf1" },
  { fg: "#0e7490", bg: "#cffafe" },
  { fg: "#4338ca", bg: "#e0e7ff" },
];

/** FNV-1a — stable acrossruns, unlike `hashCode` tricks that vary. */
function hash(name: string): number {
  let h = 2166136261;
  for (let i = 0; i< name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** The color pair for one member; same name always gets the same pair. */
export function memberColor(name: string): MemberColor {
  return PALETTE[hash(name) % PALETTE.length]!;
}

/** Avatar glyph: first character, upper-cased for latin. */
export function initial(name: string): string {
  const ch= name.trim().charAt(0);
  return ch === "" ? "?": ch.toUpperCase();
}
