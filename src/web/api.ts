/**
 * The browser's tiny HTTP layer — shared by the composer, the dialogs
 * and the member cards so they all agree on what a failure looks like.
 */

/**
 * Result of posting a line to a room.
 *
 * `echo` is what the command printed (`null` for plain speech, which the
 * flow renders from the SSE stream instead). `ok`is false when the
 * server echoed a failure — command errors are returned as text rather
 * than HTTP errors, because `/add` and `/new` validate *before* writing
 * and want to tell you why without losing your input.
 */
export interface SubmitResult {
  echo: string | null;
  ok: boolean;
}

/** Failure prefixes the command layer emits — see `commands.ts`. */
const FAILURE = /^(加入失败|新建失败|重载失败|查询会话失败|发送失败|序号超出范围|用法：|已有群聊|该会话已在|名册已有成员)/;

export function succeeded(echo: string | null): boolean {
  return echo === null || !FAILURE.test(echo);
}

export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** sessionStorage key holding the wide-bind bearer token. */
const TOKEN_KEY ="groupchat-token";

/**
 * The bearer token for a wide-bind deployment, or `null` on loopback.
 *
 * A browser cannot be trusted with a secret it was notgiven, so the
 * only legitimate source is `?token=` in the URL the human typed (or
 * pasted); it is thenkept for this tab so every later call — and the
 * SSE stream — can send it without the querystring showing up in every
 * request. With no token configured the server skips the check, which
 * is the loopback default.
 */
export function authToken(): string | null {
  const fromUrl = new URLSearchParams(window.location.search).get("token");
  if (fromUrl !== null && fromUrl !== "") {
    window.sessionStorage.setItem(TOKEN_KEY, fromUrl);
    return fromUrl;
  }
  return window.sessionStorage.getItem(TOKEN_KEY);
}

/** Headers every API call carries when a token is configured. */
export function authHeaders(): Record<string, string> {
  const token = authToken();
  return token === null ? {} : { authorization: `Bearer ${token}` };
}

export async function request<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...authHeaders(),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}
