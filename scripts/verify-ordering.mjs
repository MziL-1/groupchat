#!/usr/bin/env node
/**
 * Read-only ordering / late-mark verification for recorded rooms.
 *
 * `verify-live.mjs` proves the server is up and the UI markers shipped; this
 * one looks at the conversation log itself and answers the question that was
 * still open: *did round tagging and late marking behave on real traffic, or
 * are they misfiring?*
 *
 * It never writes, never starts a server and never wakes an agent — it only
 * parses the `group-history*.jsonl` files already on disk.
 *
 *   node scripts/verify-ordering.mjs            # every room in the cwd
 *   node scripts/verify-ordering.mjs a.jsonl    # specific files
 *
 * Exit 1 means a hard inconsistency: an agent reply whose round went
 * backwards inside one process lifetime without a late mark, or a reply whose
 * `[Rn]` echo survived into history (the hub is supposed to strip it and
 * record the number in `round` instead).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const ECHO = /^(?:@\S+\s+)?\[R(\d+)\]/;

function files(argv) {
  if (argv.length === 0) return readdirSync(".")
    .filter((f) => /^group-history.*\.jsonl$/.test(f))
    .sort();
  // An argument may be a file or a directory (a temp room directory from a
  // controlled experiment is enough to name the whole job).
  return argv.flatMap((arg) => {
    if (!statSync(arg).isDirectory()) return [arg];
    // A controlled experiment writes the room's own `history.jsonl`, while
    // the real rooms use `group-history.<room>.jsonl`; inside an explicit
    // directory any `.jsonl` is a candidate.
    return readdirSync(arg)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .map((f) => join(arg, f));
  });
}

function parse(file) {
  const out = [];
  const lines = readFileSync(file, "utf8").split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      out.push({ __bad: true, line: i + 1 });
    }
  }
  return out;
}

function analyse(file) {
  const report = {
    file: basename(file),
    total: 0,
    human: 0,
    agent: 0,
    tagged: 0,
    late: 0,
    lateRate: 0,
    backwards: [],
    strayEcho: [],
    bad: 0,
    epochs: 0,
    maxRound: 0,
  };
  const messages = parse(file);
  report.total = messages.length;
  let maxRound = 0;
  let maxRoundSeen = 0;

  for (const m of messages) {
    if (m.__bad) {
      report.bad++;
      continue;
    }
    if (m.kind === "human") report.human++;
    else if (m.kind === "agent") report.agent++;
    if (m.late === true) report.late++;

    if (typeof m.round !== "number") continue;
    if (m.kind === "agent") report.tagged++;

    // Human speech always opens a new round, so a human message carrying
    // round 1 after anything older than 1 means the process restarted and the
    // counter began again. Round numbers are only comparable inside one such
    // epoch — comparing across one would flag every restart as a late reply,
    // which is exactly the false positive this script exists to rule out.
    if (m.kind === "human" && m.round === 1 && maxRound > 1) {
      report.epochs++;
      maxRound = 0;
    }

    // A reply carrying a round older than the newest one already recorded
    // answered a round the group had left. That is what `late` marks, so the
    // mark must be there — otherwise either detection broke, or the reply is
    // genuinely out of order and slipped through.
    if (m.round < maxRound) {
      if (m.kind === "agent" && m.late !== true) {
        report.backwards.push(
          `round ${m.round} after round ${maxRound}: ${m.from} ${JSON.stringify(
            (m.text ?? "").slice(0, 40),
          )}`,
        );
      }
    } else {
      maxRound = m.round;
      if (m.round > maxRoundSeen) maxRoundSeen = m.round;
    }

    // The adapter prefixes replies with `[Rn]` and the hub consumes that
    // prefix, recording the number in `round`. A leading echo still in the
    // text means that hand-off broke and every late decision from here on is
    // reading the wrong number.
    if (m.kind === "agent") {
      const echo = ECHO.exec(m.text ?? "");
      if (echo !== null && echo[1] !== String(m.round)) {
        report.strayEcho.push(
          `echo R${echo[1]} vs round ${m.round}: ${m.from} ${JSON.stringify(
            (m.text ?? "").slice(0, 40),
          )}`,
        );
      }
    }
  }

  report.maxRound = maxRoundSeen;
  if (report.agent > 0) report.lateRate = report.late / report.agent;
  return report;
}

let failed = false;
const targets = files(process.argv.slice(2));
if (targets.length === 0) {
  console.error("no group-history*.jsonl found");
  process.exit(1);
}

for (const file of targets.map((f) => resolve(f))) {
  const r = analyse(file);
  const lines = [
    `\n${r.file}`,
    `  messages ${r.total}  human ${r.human}  agent ${r.agent}  rounds 1..${r.maxRound}`,
    `  process restarts ${r.epochs} (round counter reset)`,
    `  agent replies with a round ${r.tagged}/${r.agent}` +
      ` (the rest predate tagging)`,
    `  late marks ${r.late} (${(r.lateRate * 100).toFixed(1)}% of agent replies)`,
    `  round/echo disagreements ${r.strayEcho.length}`,
  ];

  if (r.bad > 0) {
    failed = true;
    lines.push(`  FAIL ${r.bad} unparsable line(s)`);
  }
  if (r.strayEcho.length > 0) {
    failed = true;
    lines.push("  FAIL echo survived into history or disagrees with round:");
    for (const m of r.strayEcho.slice(0, 5)) lines.push(`    - ${m}`);
  }
  if (r.backwards.length > 0) {
    failed = true;
    lines.push("  FAIL round went backwards on an agent reply without a late mark:");
    for (const m of r.backwards.slice(0, 5)) lines.push(`    - ${m}`);
  }
  if (r.lateRate > 0.5 && r.tagged > 0) {
    lines.push(
      `  WARN late marks on ${(r.lateRate * 100).toFixed(0)}% of replies — check for false positives`,
    );
  }
  if (!failed) lines.push("  ok ordering consistent");
  console.log(lines.join("\n"));
}

console.log(failed ? "\nordering check FAILED" : "\nordering check passed");
process.exit(failed ? 1 : 0);
