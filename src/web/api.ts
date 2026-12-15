/**
 * The browser's tiny HTTP layer — shared by the composer,the dialogs
 * and the member cards so they all agree on what a failure looks like.
 */

/**
 * Result of posting a line to a room.
 *
 * `echo` is what the command printed(`null` for plain speech, which the
 * flow renders from the SSE stream instead). `ok` is falsewhen the
 * server echoed a failure — command errors are returned as text rather
 * than HTTP errors, because `/add` and `/new` validate*before* writing
 * and want to tell you why without losing your input.
 */
export interface SubmitResult {
  echo: string | null;
  ok: boolean;
}

/** Failure prefixes the command layer emits — see`commands.ts`. */
const FAILURE = /^(加入失败|新建失败|重载失败|查询会话失败|发送失败|序号超出范围|用法：|已有群聊|该会话已在|名册已有成员)/;

export function succeeded(echo: string | null): boolean {
  return echo === null || !FAILURE.test(echo);
}

export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}
