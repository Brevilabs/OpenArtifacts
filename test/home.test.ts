import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config.js";
import { scriptHashSource, sha256Hex } from "../src/hash.js";
import { newAccountId, newApiToken, newDocId, newTokenId } from "../src/ids.js";
import worker from "../src/index.js";
import { signPayload } from "../src/session.js";

/**
 * Home (`GET /home`) and the top bar's link to it, through the real Worker and
 * real D1.
 */
const API = "https://api.openartifacts.ai";
const SERVING = "https://openartifacts.site";
const SECRET = "k".repeat(32);

const HOSTS = {
  SERVING_HOST: "openartifacts.site",
  API_HOST: "api.openartifacts.ai",
  READER_SESSION_SECRET: SECRET,
  OAUTH_GITHUB_CLIENT_ID: "github-client",
  OAUTH_GITHUB_CLIENT_SECRET: "github-secret",
} as Partial<Env>;

async function get(url: string, over: Partial<Env> = HOSTS, headers: Record<string, string> = {}, method = "GET"): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(url, { method, headers }), { ...env, ...over } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const session = async (accountId: string) =>
  ({ cookie: `__Host-oa_session=${await signPayload(SECRET, "session", { a: accountId }, Date.now() + 60_000)}` });

let counter = 0;
async function account(): Promise<{ id: string; email: string; token: string }> {
  const id = newAccountId();
  const email = `home${counter++}@acme.com`;
  await env.DB.prepare("INSERT INTO accounts (id, email, created_at, plan, plan_checked_at) VALUES (?, ?, ?, 'pro', ?)")
    .bind(id, email, Date.now(), Date.now())
    .run();
  const token = newApiToken();
  await env.DB.prepare("INSERT INTO tokens (id, token_hash, account_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(newTokenId(), await sha256Hex(token), id, Date.now())
    .run();
  return { id, email, token };
}

/** A live doc row and its first version, written directly: Home reads D1 and nothing else. `landed: false` is a first push that died before its version. */
async function doc(owner: string, title: string, at: number, linkAccess: "anyone" | "invited" = "anyone", landed = true): Promise<string> {
  const id = newDocId();
  await env.DB.prepare(
    "INSERT INTO docs (id, owner, title, latest_version, created_at, updated_at, link_access) VALUES (?, ?, ?, 1, ?, ?, ?)",
  )
    .bind(id, owner, title, at, at, linkAccess)
    .run();
  if (landed) {
    await env.DB.prepare("INSERT INTO versions (doc_id, n, size, title, created_at) VALUES (?, 1, 1, ?, ?)").bind(id, title, at).run();
  }
  return id;
}

const invite = (docId: string, email: string) =>
  env.DB.prepare("INSERT INTO doc_invites (doc_id, email, role, created_at) VALUES (?, ?, 'view', ?)").bind(docId, email, Date.now()).run();

describe("Hosted browser session", () => {
  const app = "https://app.openartifacts.ai";
  const brand = "https://openartifacts.ai";
  const hosts = { ...HOSTS, APP_HOST: "app.openartifacts.ai" };

  afterEach(() => { vi.restoreAllMocks(); });

  it("leaves both sessions alone if the account site cannot finish sign-out", async () => {
    const headers = { ...await session((await account()).id), origin: app };
    const probe = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new Error("unreachable"));
    for (let i = 0; i < 2; i++) {
      const res = await get(app + "/signin/sign-out", hosts, headers, "POST");
      expect(res.status).toBe(503);
      expect(res.headers.has("set-cookie")).toBe(false);
      expect(await res.text()).toContain("still signed in");
      expect(await (await get(app + "/home", hosts, headers)).text()).toContain("Your pages");
    }
    expect(probe).toHaveBeenCalledWith(brand + "/account/sign-out", expect.objectContaining({ method: "HEAD" }));
  });

  it("reports only a boolean to the landing page, including for stale sessions", async () => {
    const me = await account();
    const path = app + "/signin/session";
    const headers = await session(me.id);
    const status = await get(path, hosts, { ...headers, origin: brand });
    expect(status.headers.get("access-control-allow-origin")).toBe(brand);
    expect(status.headers.get("access-control-allow-credentials")).toBe("true");
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect(await status.json()).toEqual({ signedIn: true });
    const expired = await signPayload(SECRET, "session", { a: me.id }, Date.now() - 1000);
    for (const cookie of ["", "__Host-oa_session=bogus", `__Host-oa_session=${expired}`, (await session(newAccountId())).cookie]) {
      expect(await (await get(path, hosts, { cookie, origin: brand })).json()).toEqual({ signedIn: false });
    }
    for (const origin of ["null", SERVING, "https://www.openartifacts.ai", brand + ".example.org"]) {
      const res = await get(path, hosts, { ...headers, origin });
      expect(res.status).toBe(404);
      expect(res.headers.has("access-control-allow-origin")).toBe(false);
    }
    expect((await get(API + "/signin/session", HOSTS, { origin: brand })).status).toBe(404);
  });

  it("shows the active email and signs out only on a trusted POST", async () => {
    const me = await account();
    const headers = await session(me.id);
    const html = await (await get(app + "/home", hosts, headers)).text();
    expect(html).toContain(`Signed in as <bdi>${me.email}</bdi>`);
    expect(html).toContain('<form method="post" action="/signin/sign-out"><button type="submit">Sign out</button>');
    expect(html).toContain('role="search" aria-label="Your pages">');
    expect(html).toContain("Signing out clears My pages and Account.");
    expect(html).toContain("Share and comment access can last up to 24 hours.");
    const path = app + "/signin/sign-out";
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
    for (const origin of [app, brand]) {
      const res = await get(path, hosts, { ...headers, origin }, "POST");
      expect(res.headers.get("set-cookie")).toContain("__Host-oa_session=;");
      expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(res.headers.get("referrer-policy")).toBe("strict-origin");
      const body = await res.text();
      expect(body).toContain('method="post" action="https://openartifacts.ai/account/sign-out"');
      expect(body).not.toContain(me.email);
      expect(res.headers.get("set-cookie")).toContain("__Host-oa_login=;");
      const script = /<script>(.*?)<\/script>/.exec(body)![1]!;
      expect(res.headers.get("content-security-policy")).toContain(await scriptHashSource(script));
    }
    for (const res of [
      await get(path, hosts, { origin: app }),
      await get(path, hosts, {}, "POST"),
      await get(path, hosts, { origin: SERVING }, "POST"),
      await get(path, hosts, { origin: "null" }, "POST"),
      await get(API + "/signin/sign-out", HOSTS, { origin: brand }, "POST"),
    ]) {
      expect(res.status).toBe(404);
      expect(res.headers.has("set-cookie")).toBe(false);
    }
  });
});

describe("GET /home", () => {
  it("sends a signed-out visitor to sign-in, returning to /home", async () => {
    const response = await get(`${API}/home`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Sign in to see your pages");
    expect(html).toContain('name="next" value="/home"');
    expect(html).not.toContain("Your pages</h1>");
  });

  it("lists exactly the account's live pages, linked keys included, with their access", async () => {
    const me = await account();
    const other = await account();
    const base = 1_700_000_000_000;
    const pub = await doc(me.id, "Public one MiXeD 100% Literal", base);
    const solo = await doc(me.id, "Solo <script>alert(1)</script>", base + 1000, "invited");
    const shared = await doc(me.id, "Shared two MiXeD 100% Literal", base + 2000, "invited");
    await invite(shared, "a@acme.com");
    await invite(shared, "b@acme.com");
    const one = await doc(me.id, "Shared one", base + 3000, "invited");
    await invite(one, "a@acme.com");
    const linked = await doc("cplus_owner_linked", "From my key MiXeD 100% Literal", base + 4000);
    await env.DB.prepare("INSERT INTO owner_links (external_owner, account_id, created_at) VALUES (?, ?, ?)")
      .bind("cplus_owner_linked", me.id, Date.now())
      .run();
    const gone = await doc(me.id, "Deleted one", base + 5000);
    await env.DB.prepare("UPDATE docs SET deleted_at = ? WHERE id = ?").bind(Date.now(), gone).run();
    const theirs = await doc(other.id, "Someone else", base + 6000);
    const failed = await doc(me.id, "Never landed", base + 7000, "anyone", false);

    const response = await get(`${API}/home`, HOSTS, await session(me.id));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    const csp = response.headers.get("content-security-policy")!;
    const html = await response.text();
    const inlineScript = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(csp).toContain(`script-src ${await scriptHashSource(inlineScript)}`);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    // Nothing from a third party: the fonts are named, not loaded.
    expect(html).not.toContain("fonts.googleapis.com");
    expect(html).toContain("Signing out clears My pages.");
    expect(csp).not.toMatch(/font-src|https:/);

    expect(html).toContain("Your pages");
    for (const id of [pub, solo, shared, one, linked]) expect(html).toContain(`href="${SERVING}/d/${id}"`);
    for (const id of [gone, theirs, failed]) expect(html).not.toContain(id);
    expect(html).not.toContain("Deleted one");
    expect(html).not.toContain("Someone else");
    // Newest first.
    expect(html.indexOf("From my key")).toBeLessThan(html.indexOf("Shared one"));
    expect(html.indexOf("Shared one")).toBeLessThan(html.indexOf("Public one"));
    expect(html).toContain('<span class="a">Public</span><span class="d">Nov 14, 2023</span>');
    expect(html).toContain('<span class="a">Only you</span>');
    expect(html).toContain('<span class="a">Private · 2 people</span>');
    expect(html).toContain('<span class="a">Private · 1 person</span>');
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&lt;script&gt;alert(1)");

    const search = await get(`${API}/home?q=${encodeURIComponent("mIxEd 100%")}`, HOSTS, await session(me.id));
    expect(search.status).toBe(200);
    const results = (await search.json() as { pages: Array<{ id: string; url: string }> }).pages;
    expect(results.map((row) => row.id)).toEqual([linked, shared, pub]);
    expect(results.map((row) => row.url)).toEqual([linked, shared, pub].map((id) => `${SERVING}/d/${id}`));
    expect(results.some((row) => row.id === gone || row.id === theirs || row.id === failed)).toBe(false);
    expect(search.headers.get("cache-control")).toBe("no-store");
    expect(search.headers.get("referrer-policy")).toBe("no-referrer");
    expect(search.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("says so in one line when nothing is published", async () => {
    const me = await account();
    const html = await (await get(`${API}/home`, HOSTS, await session(me.id))).text();
    expect(html).toContain("Nothing published yet. Ask your agent to publish a page.");
    expect(html).not.toContain('<ul class="pages">');
  });

  it("pages by 50 and follows the cursor to the rest; a bad cursor starts over", async () => {
    const me = await account();
    for (let i = 0; i < 51; i++) await doc(me.id, `Page ${String(i).padStart(2, "0")}`, 1_000 + i);
    const headers = await session(me.id);

    const first = await (await get(`${API}/home`, HOSTS, headers)).text();
    expect(first.match(/<li>/g)).toHaveLength(50);
    expect(first).toContain("Page 50");
    expect(first).not.toContain("Page 00<");
    const more = /href="(\/home\?cursor=[^"]+)"/.exec(first);
    expect(more).not.toBeNull();

    const second = await (await get(`${API}${more![1]!}`, HOSTS, headers)).text();
    expect(second.match(/<li>/g)).toHaveLength(1);
    expect(second).toContain("Page 00");
    expect(second).not.toContain("Show more");

    const searchOld = await get(`${API}/home?q=Page%2000`, HOSTS, headers);
    const oldResults = (await searchOld.json() as { pages: Array<{ id: string }> }).pages;
    expect(oldResults).toHaveLength(1);
    const oldId = oldResults[0]!.id;
    expect((await env.DB.prepare("SELECT title FROM docs WHERE id = ?").bind(oldId).first<{ title: string }>())?.title).toBe("Page 00");
    const idMatch = await get(`${API}/home?q=${encodeURIComponent(`/d/${oldId}`)}`, HOSTS, headers);
    expect((await idMatch.json() as { pages: Array<{ id: string }> }).pages[0]!.id).toBe(oldId);
    const broad = await get(`${API}/home?q=Page`, HOSTS, headers);
    expect((await broad.json() as { pages: Array<{ title: string }> }).pages.map(row => row.title)).toEqual(Array.from({ length: 8 }, (_, i) => `Page ${String(50 - i).padStart(2, "0")}`));

    const bad = await get(`${API}/home?cursor=nonsense`, HOSTS, headers);
    expect(bad.status).toBe(200);
    expect((await bad.text()).match(/<li>/g)).toHaveLength(50);
  });

  it("search is session-only and empty queries return no suggestions", async () => {
    const signedOut = await get(`${API}/home?q=Page`);
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("content-type")).toContain("application/json");
    expect(signedOut.headers.get("cache-control")).toBe("no-store");
    expect(await signedOut.json()).toEqual({ error: "sign_in_required" });
    const me = await account();
    const headers = await session(me.id);
    const empty = await get(`${API}/home?q=%20%20%20`, HOSTS, headers);
    const marker = empty.headers.get("X-Home-Session");
    expect(marker).toBeTruthy();
    expect(await (await get(`${API}/home`, HOSTS, headers)).text()).toContain(`data-session="${marker}"`);
    const other = await get(`${API}/home?q=`, HOSTS, await session((await account()).id));
    expect(other.headers.get("X-Home-Session")).not.toBe(marker);
    expect(empty.status).toBe(200);
    expect(empty.headers.get("content-type")).toContain("application/json");
    expect(empty.headers.get("cache-control")).toBe("no-store");
    expect(await empty.json()).toEqual({ pages: [] });
  });

  it("has an Account button only when ACCOUNT_ACTION_URL is set", async () => {
    const me = await account();
    const headers = await session(me.id);
    const hosted = await (await get(`${API}/home`, { ...HOSTS, ACCOUNT_ACTION_URL: "https://openartifacts.ai/account" }, headers)).text();
    expect(hosted).toMatch(/<a class="account" href="https:\/\/openartifacts.ai\/account" target="_blank" rel="noopener noreferrer" aria-label="Account">Account<\/a>/);
    const selfHosted = await (await get(`${API}/home`, { ...HOSTS, ACCOUNT_ACTION_URL: "" }, headers)).text();
    expect(selfHosted).toContain('action="/signin/out"');
    expect(selfHosted).toContain('name="next" value="/home"');
    expect(selfHosted).not.toContain('aria-label="Account"');
    // A destination the operator got wrong costs the button, not the page.
    const broken = await get(`${API}/home`, { ...HOSTS, ACCOUNT_ACTION_URL: "http://evil.test/" }, headers);
    expect(broken.status).toBe(200);
    expect(await broken.text()).not.toContain('aria-label="Account"');
  });

  it("is the API host's alone, GET only, and absent without reader sign-in", async () => {
    const me = await account();
    const headers = await session(me.id);
    for (const path of ["/home", "/home?q=Page"]) {
      const served = await get(`${SERVING}${path}`, HOSTS, headers);
      expect(served.status).toBe(404);
      expect(await served.text()).not.toContain("Your pages");
    }
    expect((await get(`${API}/home`, HOSTS, headers, "POST")).status).toBe(404);
    expect(await (await get(`${API}/home/`, HOSTS, headers)).text()).not.toContain("Your pages");
    const bare = { ...HOSTS, READER_SESSION_SECRET: undefined } as Partial<Env>;
    expect((await get(`${API}/home`, bare, headers)).status).toBe(404);
  });
});

describe("Home in a served page's top bar", () => {
  it("is a plain link to /home in every page's bar, and the bar's bytes do not vary by cookie", async () => {
    const me = await account();
    const id = await doc(me.id, "A page", Date.now());
    await env.DOCS.put(`docs/${id}/v1.html`, "<!doctype html><html><head><title>A</title></head><body><p>hi</p></body></html>");

    const plain = await get(`${SERVING}/d/${id}`);
    const cookied = await get(`${SERVING}/d/${id}`, HOSTS, await session(me.id));
    const html = await plain.text();
    expect(html).toContain('<a class="openartifacts-home" href="https://api.openartifacts.ai/home"');
    expect(await cookied.text()).toBe(html);

    // With an app host, the bar's Home, Share and page script all point there.
    const onApp = await (await get(`${SERVING}/d/${id}`, { ...HOSTS, APP_HOST: "app.openartifacts.ai" })).text();
    expect(onApp).toContain('<a class="openartifacts-home" href="https://app.openartifacts.ai/home"');
    expect(onApp).toContain(`href="https://app.openartifacts.ai/share/${id}"`);
    expect(onApp).toContain('src="https://app.openartifacts.ai/embed/page.js"');
    expect(onApp).not.toContain("https://api.openartifacts.ai");

    // A server with no reader sign-in renders no bar, and has no Home to link to.
    const bare = await (await get(`${SERVING}/d/${id}`, { ...HOSTS, READER_SESSION_SECRET: undefined })).text();
    expect(bare).not.toContain("openartifacts-home");
  });
});
