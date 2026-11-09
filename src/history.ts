import { appendFileSync, readFileSync } from "node:fs";

export interface GroupMessage {
  id: string;
  ts: number;
  from: string;
  to: string[];
  text: string;
  kind: "human" | "agent";
  round: number | null;
}

export class History {
  constructor(private readonly file: string) {}

  append(m: GroupMessage): void {
    appendFileSync(this.file, `${JSON.stringify(m)}\n`, "utf8");
  }

  last(n: number): GroupMessage[] {
    const all = this.all();
    if (n >= all.length) {
      return all;
    }
    return all.slice(all.length - n);
  }

  all(): GroupMessage[] {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return [];
    }

    const messages: GroupMessage[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        messages.push(JSON.parse(line) as GroupMessage);
      } catch {
        // skip corrupted line
      }
    }
    return messages;
  }
}
