/**
 * The signed values private sharing hands out, and the cookies they travel in:
 * a reader session, a read-only grant for one publisher's origin, the binding of
 * an OAuth handshake to the browser that started it, and the Share popover's
 * per-document token and the cookie that binds its sign-in popup.
 *
 * These are an HMAC over a short JSON payload, keyed by
 * `READER_SESSION_SECRET`. A browser session and the credentials it issues
 * share a revocation id. Only signed-out sessions require storage.
 *
 * **The purpose is part of the signed input.** A value minted for one purpose
 * fails the MAC check for every other, so a URL grant cannot be replayed as a
 * session and a session cannot be presented as a grant.
 */
import { sha256Hex } from "./hash.js";
import { isDocId } from "./ids.js";
import { EMBED_SIGNIN_PATH, HOME_PATH, OPEN_PREFIX, SHARE_PREFIX, docPath, parseDocPath } from "./paths.js";

export const SESSION_COOKIE = "__Host-oa_session";
export const GRANT_COOKIE = "__Host-oa_grant";
export const LOGIN_COOKIE = "__Host-oa_login";

/**
 * `grant-url` and `grant-cookie` are the same read-only grant for one
 * publisher's origin, in the URL for a minute and in the cookie for an hour.
 * They are separate purposes so a leaked URL grant cannot be planted as a cookie.
 *
 * `signup` is the ten-minute token that carries a mailbox proved by an emailed
 * code from the code page to the Terms step, and `email-code` keys the hash an
 * emailed code is stored under, so neither can be replayed as any other value.
 *
 * `share-token` is the Share popover's credential, one account and one
 * document, and `embed-signin` is the ten-minute cookie that ties the popup's
 * return from a provider to the request that opened it. The comments read
 * ticket is sealed separately because it passes through publisher scripts.
 */
export type Purpose =
  | "session"
  | "grant-url"
  | "grant-cookie"
  | "login"
  | "signup"
  | "email-code"
  | "email-recipient-v1"
  | "share-token"
  | "embed-signin";

/**
 * How long a comments read ticket is good for. The page relays a fresh one with
 * every threads read (every 30 seconds while it is visible), so this only bounds
 * how long a reader the owner removes can keep reading names on an open page.
 */
export const THREADS_READ_TTL_MS = 5 * 60 * 1000;

/** The header the comments frame sends its read ticket in. */
export const THREADS_READ_HEADER = "x-openartifacts-read-ticket";

/** How long a Share popover token is good for. One sign-in per document per day. */
export const SHARE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long the popup's binding cookie lives, and how long a frame keeps polling
 * for its sign-in: the time a person may take to sign in, not a credential's life.
 */
export const EMBED_SIGNIN_TTL_MS = 10 * 60 * 1000;

/**
 * The cookie that binds a popup's return from Google or GitHub to the request
 * that opened it (`embed.ts`). One cookie per handshake, named by the first 16
 * hex characters of the nonce's hash, so two popovers signing in at once keep
 * separate bindings. The value still verifies only for its own full `{d, h}`,
 * so the short name adds no trust.
 */
export const EMBED_COOKIE_PREFIX = "__Host-oa_embed_";
export const embedCookieName = (h: string): string => `${EMBED_COOKIE_PREFIX}${h.slice(0, 16)}`;

/** The nonce hash in a popup url: lowercase SHA-256 hex. */
export const EMBED_HASH = /^[0-9a-f]{64}$/;

/** How long a signed-in reader stays signed in on the app host. */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
      c.charCodeAt(0),
    );
  } catch {
    return null;
  }
}

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    usage,
  ]);
}

/**
 * `text` keyed by the secret under `purpose`, as lowercase hex. For a value that
 * is stored rather than handed out: an emailed code is six digits, so an
 * unkeyed hash of it would be recovered instantly by anyone who read the table.
 */
export async function macHex(secret: string, purpose: Purpose, text: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(`${purpose}.${text}`));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `payload` plus an expiry, signed. The result is a cookie- and URL-safe string. */
export async function signPayload(
  secret: string,
  purpose: Purpose,
  payload: Record<string, string>,
  expiresAt: number,
): Promise<string> {
  const body = toBase64Url(encoder.encode(JSON.stringify({ ...payload, exp: expiresAt })));
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(`${purpose}.${body}`));
  return `${body}.${toBase64Url(new Uint8Array(mac))}`;
}

/** The payload of a value signed for `purpose` that has not expired, else null. */
export async function verifyPayload(
  secret: string,
  purpose: Purpose,
  token: string | null,
  now: number,
): Promise<Record<string, string> | null> {
  const [body, mac, ...extra] = token?.split(".") ?? [];
  if (!body || !mac || extra.length > 0) return null;
  const macBytes = fromBase64Url(mac);
  if (macBytes === null) return null;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret, "verify"),
    macBytes,
    encoder.encode(`${purpose}.${body}`),
  );
  if (!valid) return null;

  try {
    const decoded = fromBase64Url(body);
    const payload = decoded && JSON.parse(new TextDecoder().decode(decoded));
    return payload && typeof payload.exp === "number" && payload.exp > now ? payload : null;
  } catch {
    return null;
  }
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

/** A `__Host-` cookie: `Secure`, `Path=/` and no `Domain`, which the prefix requires. */
export function cookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

/** A signed session id is not a bearer credential. Older sessions lack the
 * random id, so use a digest of their signed body until they expire. */
export async function readSession(db: D1Database, request: Request, secret: string, now: number) {
  const token = readCookie(request, SESSION_COOKIE);
  const claims = await verifyPayload(secret, "session", token, now);
  if (!token || typeof claims?.a !== "string") return null;
  const id = claims.s ?? await sha256Hex(token.split(".")[0]!);
  return await revoked(db, id) ? null : { accountId: claims.a, id, expiresAt: Number(claims.exp) };
}

export async function revoked(db: D1Database, id: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM revoked_browser_sessions WHERE id = ?").bind(id).first()) !== null;
}

/** All derived credentials expire with the session or sooner. Sweep expired
 * records on the only write path. No scheduled job is needed. */
export async function revokeSession(db: D1Database, request: Request, secret: string, now: number) {
  const session = await readSession(db, request, secret, now);
  if (!session) return;
  await db.batch([
    db.prepare("DELETE FROM revoked_browser_sessions WHERE expires_at <= ?").bind(now),
    db.prepare("INSERT OR IGNORE INTO revoked_browser_sessions (id, expires_at) VALUES (?, ?)")
      .bind(session.id, session.expiresAt),
  ]);
}

// Publisher scripts see a read ticket. Keep its revocation id opaque and
// unlinkable across requests, including two reads of the same document.
async function ticketKey(secret: string) {
  const key = await crypto.subtle.digest("SHA-256", encoder.encode("threads-read-v2." + secret));
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function issueReadTicket(secret: string, doc: string, sessionId: string, exp: number) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = encoder.encode(JSON.stringify({ s: sessionId, exp }));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(doc) }, await ticketKey(secret), data,
  );
  return toBase64Url(new Uint8Array([...iv, ...new Uint8Array(sealed)]));
}

export async function validReadTicket(db: D1Database, secret: string, doc: string, ticket: string | null, now: number) {
  if (!ticket || ticket.length > 256) return false;
  const bytes = fromBase64Url(ticket);
  if (!bytes) return false;
  try {
    const data = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(doc) },
      await ticketKey(secret), bytes.slice(12),
    );
    const { s, exp } = JSON.parse(new TextDecoder().decode(data));
    return exp > now && (s === "cli" || !(await revoked(db, s)));
  } catch {
    return false;
  }
}

/** The one query a return path may carry: the share page's request for its sign-in page. */
const SHARE_SIGNIN_QUERY = "?signin";

/**
 * A return path the sign-in pages may redirect to: `/open/{docId}[/v{n}]`,
 * `/share/{docId}[?signin]`, Home (`/home`) or the Share popover's popup, `/embed/sign-in?doc=…&h=…`, and
 * nothing else. Rebuilt from the parsed parts rather than echoed, so what a
 * form field or a cookie carried can never become a different location: no
 * absolute url, no `//host`, no fragment, no other query parameter (the popup's
 * `switch` is dropped), and not the `/open/{docId}/request` route, which answers
 * only a POST.
 */
export function returnPath(candidate: string | null): string | null {
  if (candidate === null) return null;
  if (candidate.startsWith(`${EMBED_SIGNIN_PATH}?`)) return popupPath(candidate);
  if (candidate === HOME_PATH) return HOME_PATH;
  const open = parseDocPath(candidate, OPEN_PREFIX);
  if (open !== null) return docPath(OPEN_PREFIX, open);
  // A bare `?signin` is kept on a share path, and only there: it picks the
  // sign-in page over the visitor view of a public document, which is what "Use
  // another account" must land on. It names no location, so it adds no redirect.
  const picked = candidate.endsWith(SHARE_SIGNIN_QUERY);
  const share = parseDocPath(picked ? candidate.slice(0, -SHARE_SIGNIN_QUERY.length) : candidate, SHARE_PREFIX);
  return share !== null && share.pinned === null ? `${docPath(SHARE_PREFIX, share)}${picked ? SHARE_SIGNIN_QUERY : ""}` : null;
}

/** The popup's own address, `/embed/sign-in?doc={docId}&h={hash}`, or null if either parameter is not well formed. */
export function popupPath(candidate: string): string | null {
  const { pathname, searchParams, hash } = new URL(candidate, "https://x");
  const doc = searchParams.get("doc");
  const h = searchParams.get("h");
  if (pathname !== EMBED_SIGNIN_PATH || hash !== "" || doc === null || h === null) return null;
  return isDocId(doc) && EMBED_HASH.test(h) ? `${EMBED_SIGNIN_PATH}?doc=${doc}&h=${h}` : null;
}

/** Sign `accountId` in and send the browser on to `location`. */
export async function sessionRedirect(
  db: D1Database,
  request: Request,
  secret: string,
  accountId: string,
  location: string,
  now: number,
): Promise<Response> {
  // A successful account switch replaces the cookie. Revoke the outgoing
  // session here, so cancelling the sign-in popup has no side effects.
  await revokeSession(db, request, secret, now);
  const session = await signPayload(secret, "session", { a: accountId, s: crypto.randomUUID() }, now + SESSION_TTL_MS);
  return new Response(null, {
    status: 303,
    headers: {
      location,
      "set-cookie": cookie(SESSION_COOKIE, session, SESSION_TTL_MS / 1000),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}
