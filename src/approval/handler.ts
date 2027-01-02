/**
 * Device approval for CLI publishing. Browser account sign-in is handled
 * separately by browser-login.ts through the shared provider callback URLs.
 *
 * A CLI prints a device-approval URL. The person chooses Google or GitHub,
 * then an existing account approves the device. A new user accepts Terms and
 * optionally subscribes to product updates before a single POST creates their
 * free account and approves the device. No browser session is retained; the
 * token the CLI receives is the credential from then on.
 *
 * **Proving who you are and approving a terminal are two steps, and the second
 * is a `POST` a person presses.** RFC 8628 §5.4 is the reason. A provider's
 * redirect back is a `GET` that a link can cause, and someone already signed in
 * to that provider is carried straight through it with no prompt — so if the
 * redirect completed the approval, sending a victim a link would be enough to
 * attach an attacker's terminal to their account. Nothing this page does on a
 * `GET` changes what a device code is worth.
 *
 * **The device and browser-login flows set no cookie.** The handshake's
 * `state` and PKCE verifier live in the device code's own row, because the
 * browser is not the thing being authorized and has nothing to remember between
 * the three requests. The reader handshake (`reader_` rows, see `reader.ts`) is
 * the exception: it binds `state` to the browser that started it with a
 * `__Host-oa_login` cookie on this host and ends in a session cookie, and this
 * callback clears the login cookie when the handshake ends. Neither cookie is
 * ever set on a serving origin, where publishers' own scripts run.
 *
 * Every outcome is an HTML page, including the failures. The caller here is a
 * browser with a person behind it, not a client matching on an error code, so
 * `docs/http-api.md`'s JSON envelope would be the wrong answer to give them.
 */
import { syncNewsletter } from "../newsletter.js";
import { actionUrl } from "../account.js";
import { type Env } from "../config.js";
import {
  confirmDeviceApproval,
  denyDeviceApproval,
  deviceCodeIsPending,
  findPendingHandshake,
  holdProvenIdentity,
  isOtherFlowsToken,
  resolveAccountForIdentity,
  setDisplayNameIfUnset,
  startDeviceHandshake,
} from "../db.js";
import { newAccountId, newHandshakeToken } from "../ids.js";
import { SIGNIN_PREFIX } from "../paths.js";
import { defaultPlan } from "../plans.js";
import { isTopLevelRequest, withinClientLimit } from "../limits.js";
import { readBodyWithin } from "../quota.js";
import { ABOUT_LINK, brandPageHtml, escapeHtml, type BrandPage } from "../page.js";
import { readerSecret } from "../reader-config.js";
import { addressClaimedPage, SIGNIN_FAILED, termsPage } from "../reader-pages.js";
import {
  cookie,
  LOGIN_COOKIE,
  readCookie,
  returnPath,
  sessionRedirect,
  verifyPayload,
} from "../session.js";
import {
  approvalIsConfigured,
  arcticOAuthClient,
  configuredProviders,
  normalizeEmail,
  PROVIDER_ICONS,
  PROVIDER_LABELS,
  type OAuthClient,
  type ProviderId,
} from "./providers.js";

/** Path prefix of the approval surface, used by the router on the app host. */
export const APPROVAL_PREFIX = "/approve";

/** The query parameter carrying the device code the CLI is waiting on. */
export const USER_CODE_PARAM = "user_code";

/**
 * The hidden field on the confirm form.
 *
 * Deliberately not `state`. `state` is handed to whoever *starts* a handshake,
 * so an attacker who starts one on their own code knows it, and could then send
 * the provider's url to a signed-in victim and approve their own code as them.
 * This token is minted only once an identity is proved and appears only in the
 * page the returning browser receives.
 */
export const CONFIRM_TOKEN_FIELD = "confirm_token";

/** The words the confirmation page uses when the terminal named itself nothing. */
const UNNAMED_DEVICE = "that terminal";

/**
 * A device code as it may appear in a url.
 *
 * Deliberately a shape rather than a format. `newUserCode` decides the length
 * and the grouping, and this only has to exclude what cannot be a code at all,
 * so changing the format there does not strand links already printed. Upper
 * case and dashes are what RFC 8628 codes look like when a person reads one off
 * a terminal onto a phone.
 */
const USER_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,63}$/;
export const BROWSER_USER_CODE_PREFIX = "browser_";
export const isBrowserLogin = (userCode: string): boolean =>
  userCode.startsWith(BROWSER_USER_CODE_PREFIX);
/**
 * A reader signing in to open a private document. The handshake rides the same
 * rows and the same provider callback as the other two kinds, and ends in a
 * session cookie on this host (`src/reader.ts`) instead of a token or a handoff.
 */
export const READER_USER_CODE_PREFIX = "reader_";
export const isReaderLogin = (userCode: string): boolean =>
  userCode.startsWith(READER_USER_CODE_PREFIX);

/**
 * Ceiling on a submitted form.
 *
 * Both `POST` routes are unauthenticated, and `formData()` buffers whatever
 * arrives before this page can read the one short field it wants — so without a
 * bound, anyone who can reach the approval host can make the Worker hold an
 * arbitrary body. A device code and a confirm token are under a hundred bytes
 * together; a kilobyte is room for a form this page will never grow into.
 */
const MAX_FORM_BYTES = 1024;

/** The only encoding this page's own forms ever send. */
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";

export interface ApprovalDeps {
  now?: () => number;
  /** Injected by tests, since arctic's handshake reaches the network. */
  oauth?: OAuthClient;
  fetch?: typeof fetch;
  /**
   * Injected by tests that need a limiter a deployment has not declared, or a
   * verdict they choose. Production reads `env.APPROVAL_LOOKUP_LIMITER`.
   */
  limiter?: RateLimit;
}

/**
 * Fold a device code to the form the database stores, or null when the value
 * cannot be one.
 *
 * Case-folding is what lets someone read a code off one screen and type it into
 * another, which RFC 8628 expects of a user code and is the reason the flow
 * works from a phone.
 */
export function normalizeUserCode(raw: string | null): string | null {
  if (raw === null) return null;
  const code = raw.trim().toUpperCase();
  return USER_CODE_PATTERN.test(code) ? code : null;
}

/**
 * The four routes, and the one method each answers to:
 *
 * ```
 * GET  /approve                      the page that asks for a code
 * GET  /approve?user_code=…          the page that offers the providers
 * POST /approve/start/{provider}     redirects to the provider
 * GET  /approve/callback/{provider}  where the provider redirects back
 * POST /approve/confirm              the press that approves the code
 * POST /approve/deny                 the press that refuses it
 * ```
 *
 * The methods are the design rather than a convention. Only the three `POST`s
 * change what a device code is worth, and none can be caused by a link.
 *
 * @param url the request url; with no API host configured, its origin is also
 *   the redirect uri the providers are registered against (`redirectUri`)
 */
export async function handleApproval(
  request: Request,
  url: URL,
  env: Env,
  deps: ApprovalDeps = {},
): Promise<Response> {
  const [section, provider, ...extra] = url.pathname
    .slice(APPROVAL_PREFIX.length)
    .split("/")
    .filter(Boolean);

  try {
    if (section === undefined && request.method === "GET") {
      return await chooser(request, url, env, deps);
    }
    if (section === "confirm" && provider === undefined && request.method === "POST") {
      return await confirm(request, env, deps);
    }
    if (section === "deny" && provider === undefined && request.method === "POST") {
      return await deny(request, env, deps);
    }
    if (extra.length === 0 && provider !== undefined) {
      if (section === "start" && request.method === "POST") {
        return await begin(request, url, env, provider, deps);
      }
      if (section === "callback" && request.method === "GET") {
        return await prove(request, url, env, provider, deps);
      }
    }
    return page(NOT_FOUND, 404);
  } catch (error) {
    // The router's catch would answer this with the API's JSON envelope, which
    // is the wrong thing to hand a browser. Logged rather than shown: a failed
    // handshake's message can quote a provider response.
    console.error("approval failed", { path: url.pathname, error });
    return page(BROKEN, 500);
  }
}

/**
 * The page that offers the providers, once the code is known to be waiting —
 * and, with no code on the url, the page that asks for one.
 *
 * Arriving without a code is the ordinary manual path rather than a mistake.
 * The mint returns a bare `verification_uri` alongside the one with the code
 * already in it, precisely so a person can read a short address off a terminal
 * and type it into a phone; that address has to lead somewhere they can enter
 * the code they are looking at, or the manual half of RFC 8628 is advertised
 * and then unusable.
 *
 * The form is a `GET`, because submitting it only navigates to this same page
 * with the code on the url. The two `POST`s either side of it are the ones that
 * change what a code is worth, and they stay exactly as they are.
 */
async function chooser(
  request: Request,
  url: URL,
  env: Env,
  deps: ApprovalDeps,
): Promise<Response> {
  if (!approvalIsConfigured(env)) return page(NOT_CONFIGURED, 503);

  const submitted = url.searchParams.get(USER_CODE_PARAM);
  if (submitted === null || submitted.trim() === "") return codeEntry(200);

  const userCode = normalizeUserCode(submitted);
  if (userCode === null) return codeEntry(400, "That does not look like a code.");

  // Gated before the limiter, not after. This route is a plain `GET`, so a
  // hostile page can make a visitor's browser send it from their address with
  // an `<img>` — and if that were counted, twenty of them would spend the
  // visitor's allowance and their own approval would come back as `CODE_GONE`.
  // Refusing a subresource first means only requests the visitor made are
  // charged to them.
  if (!isTopLevelRequest(request)) return page(CODE_GONE, 404);

  // Counted before the row is read, so a client working through the code space
  // is stopped by the limit rather than by how many rows it can afford to
  // read. `CODE_GONE` on refusal, because a throttle and a miss have to look
  // the same: telling them apart would turn the limit into an oracle for which
  // codes are real (https://github.com/Brevilabs/OpenArtifacts/pull/62#discussion_r3928334751).
  const limiter = deps.limiter ?? env.APPROVAL_LOOKUP_LIMITER;
  if (!(await withinClientLimit(limiter, request))) return page(CODE_GONE, 404);

  const now = (deps.now ?? Date.now)();
  // Checked before the providers are offered rather than after the handshake,
  // so a stale link costs a page rather than a trip through Google. Telling a
  // visitor that a code is or is not pending is not the leak the doc ids' 404
  // rule guards against: a user code is short and meant to be read aloud, and
  // RFC 8628 expects the page to say when one is wrong. What it protects is the
  // approval itself, which no amount of knowing a code performs.
  if (!(await deviceCodeIsPending(env.DB, userCode, now))) return page(CODE_GONE, 404);

  // Forms rather than links, so no url can start a handshake. Starting one
  // approves nothing by itself, but a link that carries a signed-in visitor
  // through their provider and lands them on a confirmation they never asked
  // for is the first half of the attack the confirm step exists to stop, and
  // there is no reason to leave it lying around.
  const providers = configuredProviders(env);
  const buttons = providers
    .map(
      (provider) =>
        `<button type="submit" formaction="${APPROVAL_PREFIX}/start/${provider}">${PROVIDER_ICONS[provider]}<span>Sign in with ${PROVIDER_LABELS[provider]}</span></button>`,
    )
    .join("\n");
  const signup = `<form class="signup" method="post" action="${APPROVAL_PREFIX}/start/${providers[0]}">
    <input type="hidden" name="${USER_CODE_PARAM}" value="${escapeHtml(userCode)}">
    <div class="actions">${buttons}</div>
  </form>`;
  return page({ ...CHOOSE, detail: codeDetail(userCode), actions: signup }, 200);
}

/** Start a handshake: mint its state and verifier, and record them on the code. */
async function begin(
  request: Request,
  url: URL,
  env: Env,
  provider: string,
  deps: ApprovalDeps,
): Promise<Response> {
  if (!approvalIsConfigured(env)) return page(NOT_CONFIGURED, 503);

  const chosen = configuredProviders(env).find((id) => id === provider);
  if (chosen === undefined) return page(NOT_FOUND, 404);

  const submitted = await readSmallForm(request);
  if (submitted === null) return page(NOT_FOUND, 404);

  const userCode = normalizeUserCode(submitted.get(USER_CODE_PARAM));
  if (userCode === null) return codeEntry(400, "That does not look like a code.");

  // Gated and counted with the chooser's lookups, for the same two reasons:
  // this route also says whether a code is live, and it writes when it is.
  if (!isTopLevelRequest(request)) return page(CODE_GONE, 404);

  const limiter = deps.limiter ?? env.APPROVAL_LOOKUP_LIMITER;
  if (!(await withinClientLimit(limiter, request))) return page(CODE_GONE, 404);

  const now = (deps.now ?? Date.now)();
  const state = newHandshakeToken();
  const verifier = newHandshakeToken();
  if (!(await startDeviceHandshake(env.DB, userCode, chosen, state, verifier, now))) {
    return page(CODE_GONE, 404);
  }

  const oauth = deps.oauth ?? arcticOAuthClient(env);
  const target = oauth.authorizationUrl(chosen, redirectUri(env, url, chosen), state, verifier);

  // 303, so the browser follows with a `GET`. After a `POST`, a 302 leaves the
  // method to the browser, and the provider has no use for a re-posted body.
  return new Response(null, {
    status: 303,
    headers: { location: target.toString(), "cache-control": "no-store" },
  });
}

/**
 * The provider's redirect back, where the identity is proved, without creating
 * an account or approving a device.
 *
 * The `state` is the only thing this request carries that this page put there,
 * so it is what the handshake is looked up by. The device code and the provider
 * come out of that row rather than off the url, so neither can be swapped by
 * whoever follows the link.
 */
async function prove(
  request: Request,
  url: URL,
  env: Env,
  provider: string,
  deps: ApprovalDeps,
): Promise<Response> {
  if (!approvalIsConfigured(env)) return page(NOT_CONFIGURED, 503);

  const now = (deps.now ?? Date.now)();
  const state = url.searchParams.get("state");
  const handshake = state === null ? null : await findPendingHandshake(env.DB, state, now);
  // One page for a missing, unknown, expired or mismatched handshake. They are
  // the same thing to the person in front of it — start again — and separating
  // them on screen would tell whoever guessed at one which half was wrong.
  if (state === null || handshake === null || handshake.provider !== provider) {
    // A reader's callback is not a terminal's. When the request carries a login
    // cookie of ours, say so in the reader's words and offer the way back.
    const secret = readerSecret(env);
    const login =
      secret === null ? null : await verifyPayload(secret, "login", readCookie(request, LOGIN_COOKIE), now);
    const retry = returnPath(login?.n ?? null);
    return retry === null ? page(EXPIRED, 400) : SIGNIN_FAILED(retry);
  }

  const browser = isBrowserLogin(handshake.user_code);
  const back = (params: Record<string, string>) => {
    const configured = actionUrl(env);
    if (configured === null) return page(NOT_CONFIGURED, 503);
    const target = new URL("/account/login/callback", configured.origin);
    for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
    return new Response(null, {
      status: 303,
      headers: {
        location: target.toString(),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  };
  const endHandshake = async () => {
    await env.DB.prepare(
      `DELETE FROM device_codes
       WHERE user_code = ? AND state = ? AND confirm_token IS NULL`,
    )
      .bind(handshake.user_code, state)
      .run();
  };
  const reader = isReaderLogin(handshake.user_code);

  // A reader handshake belongs to the browser that started it. `/signin/start`
  // set a signed cookie carrying this state and the page to return to, so a
  // callback link sent to somebody else, who never started it, does not match.
  // That is the standard defence against signing a victim in as the attacker.
  let session: { secret: string; next: string } | null = null;
  if (reader) {
    const secret = readerSecret(env);
    const login =
      secret === null ? null : await verifyPayload(secret, "login", readCookie(request, LOGIN_COOKIE), now);
    const next = returnPath(login?.n ?? null);
    // Refused without touching the cookie or the handshake: a forwarded link
    // must not end the real browser's sign-in.
    if (secret === null || login?.s !== state || next === null) return SIGNIN_FAILED();
    session = { secret, next };
  }

  // From here the login cookie has done its job, whichever way the handshake
  // ends, so every reader exit also clears it rather than leaving it for the
  // rest of its ten minutes.
  const settle = (response: Response): Response => {
    if (reader) response.headers.append("set-cookie", cookie(LOGIN_COOKIE, "", 0));
    return response;
  };
  const failure = async () => {
    await endHandshake();
    return reader ? settle(SIGNIN_FAILED(session?.next)) : back({ state, error: "sign_in_failed" });
  };

  // A provider that sends `error` instead of `code` is almost always someone
  // pressing Cancel, and that deserves its own words rather than a failure.
  const code = url.searchParams.get("code");
  if (code === null)
    return browser || reader
      ? await failure()
      : page(url.searchParams.has("error") ? DECLINED : EXPIRED, 400);
  // Null once the handshake has been through here already, since the verifier is
  // cleared when it is spent. Reloading a callback cannot repeat an exchange.
  if (handshake.verifier === null)
    return browser || reader ? await failure() : page(EXPIRED, 400);

  const oauth = deps.oauth ?? arcticOAuthClient(env);
  let asserted;
  try {
    asserted = await oauth.verifiedIdentity(
      handshake.provider as ProviderId,
      redirectUri(env, url, handshake.provider as ProviderId),
      code,
      handshake.verifier,
    );
  } catch (error) {
    if (browser || reader) return await failure();
    throw error;
  }
  // Null covers a refused exchange and an address the provider will not vouch
  // for alike, and the second is the one that matters: `accounts.email` is
  // unique, so accepting an unverified address would let anyone who can assert
  // one claim the documents of whoever owns it.
  //
  // The folding happens here rather than per provider so there is exactly one
  // rule deciding when two sign-ins are the same person. Two rules would
  // eventually disagree, and disagreeing means one person with two shelves of
  // documents and no way to reunite them.
  const email = asserted === null ? null : normalizeEmail(asserted.email);
  if (asserted === null || email === null)
    return browser || reader ? await failure() : page(UNVERIFIED, 400);

  // The subject, not the email, is what brings someone back to an account. An
  // address can be reassigned to a new person; a provider's subject cannot,
  // which is why this can refuse rather than merge.
  const account = await resolveAccountForIdentity(
    env.DB,
    handshake.provider,
    asserted.subject,
    email,
    newAccountId(),
    now,
    defaultPlan(env),
    false,
  );
  // The provider's name only fills a blank: one the person chose is never replaced. A new
  // account gets it when Terms are accepted (`pending_name`).
  if (account !== null && asserted.name !== undefined)
    await setDisplayNameIfUnset(env.DB, account.id, asserted.name);
  if (
    account === null &&
    (await env.DB.prepare("SELECT 1 FROM accounts WHERE email = ?").bind(email).first())
  ) {
    if (browser || reader) await endHandshake();
    if (session !== null) return settle(addressClaimedPage(handshake.provider, session.next));
    return browser ? back({ state, error: "identity" }) : page(EMAIL_CLAIMED, 409);
  }

  // A reader who already has an account is signed in here, with no further
  // press: unlike a device approval, this hands the browser a session cookie on
  // this host and nothing a terminal could collect, and the cookie above is what
  // ties the callback to the browser that asked.
  if (session !== null && account !== null) {
    await endHandshake();
    return settle(await sessionRedirect(env.DB, request, session.secret, account.id, session.next, now));
  }

  // Only the first callback can hold a proven identity. New identities remain
  // on the expiring device row until the person accepts Terms in a POST.
  const confirmToken = newHandshakeToken();
  if (
    !(await holdProvenIdentity(
      env.DB,
      state,
      account?.id ?? null,
      confirmToken,
      now,
      account === null ? { subject: asserted.subject, email, name: asserted.name } : undefined,
    ))
  ) {
    return browser || reader ? await failure() : page(EXPIRED, 400);
  }

  if (session !== null) {
    return settle(
      termsPage(email, session.next, {
        action: `${SIGNIN_PREFIX}/confirm`,
        field: CONFIRM_TOKEN_FIELD,
        token: confirmToken,
      }),
    );
  }
  if (browser) return back({ state, code: confirmToken });

  // The machine's own name for itself, which is the only thing on this page
  // that tells someone whether the terminal waiting on this code is theirs. It
  // is client-supplied text, so it is escaped like the address beside it.
  const device =
    handshake.label === null ? UNNAMED_DEVICE : `<b><bdi>${escapeHtml(handshake.label)}</bdi></b>`;

  if (account === null) {
    return page(
      {
        title: "Create your free account",
        heading: "Create your free account.",
        message: `Continue as ${escapeHtml(email)}. Create a free account and allow ${device} to publish as you until you revoke it. If this is not your terminal, close this page.`,
        detail: codeDetail(handshake.user_code),
        actions: `<form class="signup" method="post" action="${APPROVAL_PREFIX}/confirm">
        <input type="hidden" name="${CONFIRM_TOKEN_FIELD}" value="${confirmToken}">
        <p class="terms">Three published documents are free. See our <a href="https://openartifacts.ai/privacy">Privacy Policy</a>.</p>
        <label class="newsletter"><input type="checkbox" name="newsletter" value="yes" checked> <span>Send me product updates via the Brevilabs newsletter.</span></label>
        <label class="newsletter terms-consent"><input type="checkbox" name="terms" value="yes" required> <span>I agree to the <a href="https://openartifacts.ai/terms">Terms</a>.</span></label>
        <div class="actions"><button type="submit" disabled>Create account and approve device</button></div>
      </form>
      <script>
        const signup = document.querySelector('form.signup');
        const terms = signup.elements.namedItem('terms');
        const updateButtons = () => {
          for (const button of signup.querySelectorAll('button[type="submit"]')) {
            button.disabled = !terms.checked;
          }
        };
        terms.addEventListener('change', updateButtons);
        window.addEventListener('pageshow', updateButtons);
        updateButtons();
      </script>`,
      },
      200,
    );
  }

  return page(
    {
      ...CONFIRM,
      message: `You are signed in as ${escapeHtml(email)}. Approving lets ${device} publish as you until you revoke it. If you did not start this, choose Deny: nothing is approved and the code stops working immediately.`,
      detail: codeDetail(handshake.user_code),
      actions: actions(
        [
          form(
            `${APPROVAL_PREFIX}/confirm`,
            { [CONFIRM_TOKEN_FIELD]: confirmToken },
            "Approve this device",
          ),
          form(`${APPROVAL_PREFIX}/deny`, { [CONFIRM_TOKEN_FIELD]: confirmToken }, "Deny"),
        ].join(""),
      ),
    },
    200,
  );
}

/**
 * The press that approves the code.
 *
 * The hidden confirm token is what makes this safe without a credential of its
 * own: 256 random bits that appear only on the page rendered to the browser
 * that completed the handshake. Neither a cross-site form nor whoever started
 * the handshake has ever seen it, and the write clears it, so a press cannot be
 * replayed.
 */
async function confirm(request: Request, env: Env, deps: ApprovalDeps): Promise<Response> {
  if (!approvalIsConfigured(env)) return page(NOT_CONFIGURED, 503);

  const submitted = await readSmallForm(request);
  if (submitted === null) return page(NOT_FOUND, 404);

  const token = submitted.get(CONFIRM_TOKEN_FIELD);
  const now = (deps.now ?? Date.now)();

  const accountId = newAccountId();
  const userCode =
    token === null || (await isOtherFlowsToken(env.DB, token))
      ? null
      : await confirmDeviceApproval(
          env.DB,
          token,
          now,
          submitted.get("newsletter") === "yes",
          submitted.get("terms") === "yes",
          accountId,
          defaultPlan(env),
        );
  if (userCode === null) return page(EXPIRED, 400);

  await syncNewsletter(env, accountId, deps.fetch);
  return page({ ...APPROVED, detail: codeDetail(userCode) }, 200);
}

/**
 * The press that refuses the code.
 *
 * The other half of the defence the confirm token exists for. Closing the tab
 * already refuses an approval, but it leaves the code live for the rest of its
 * lifetime — so someone who lands here for a terminal that is not theirs, which
 * is exactly the RFC 8628 §5.4 case, has no way to end it. This ends it now,
 * and the terminal polling that code is told it was refused instead of waiting
 * out the expiry to learn nothing.
 *
 * The token is cleared by whichever press lands first, so a code can be
 * approved or refused but never both, and neither can be replayed.
 */
async function deny(request: Request, env: Env, deps: ApprovalDeps): Promise<Response> {
  if (!approvalIsConfigured(env)) return page(NOT_CONFIGURED, 503);

  const submitted = await readSmallForm(request);
  if (submitted === null) return page(NOT_FOUND, 404);

  const token = submitted.get(CONFIRM_TOKEN_FIELD);
  const now = (deps.now ?? Date.now)();

  const userCode =
    token === null || (await isOtherFlowsToken(env.DB, token))
      ? null
      : await denyDeviceApproval(env.DB, token, now);
  if (userCode === null) return page(EXPIRED, 400);

  return page({ ...DENIED, detail: codeDetail(userCode) }, 200);
}

/**
 * Where the provider sends the browser back: always the API host, the address
 * Google and GitHub have on file, even when the handshake starts on the app
 * host. The API host passes the callback on to the app host with a `307`, so
 * no provider setting changes when `APP_HOST` is set. Local development has no
 * API host and uses the request's own origin. Register it with each provider
 * verbatim.
 */
export function redirectUri(env: Env, url: URL, provider: ProviderId): string {
  const apiHost = env.API_HOST?.trim().toLowerCase();
  return `${apiHost ? `https://${apiHost}` : url.origin}${APPROVAL_PREFIX}/callback/${provider}`;
}

/**
 * Parse a submitted form, or null when the request is not one this page's own
 * buttons could have sent.
 *
 * `readBodyWithin` rather than `formData()`, and the cap is on bytes actually
 * read rather than on `Content-Length`. The header is the client's own
 * assertion — a body can under-declare its size, or announce none at all when
 * it is chunked — so believing it would leave the case it was supposed to close
 * wide open. Giving up mid-stream is the only bound that holds against a body
 * that lies, and it is the same reader the push path already uses for the same
 * reason.
 *
 * Parsed as a query string because the content type says it is one. That also
 * means no field can arrive as a file part, which `formData()` would have
 * allowed and every caller would have had to guard against.
 *
 * One neutral answer for every reason, and the caller gives it the same page a
 * path that matches nothing gets. The status is not load-bearing — no browser
 * that submitted one of our forms can land here, so the reader is a probe, and
 * a distinct status per check would only tell it which one it failed.
 */
export async function readSmallForm(request: Request, maxBytes = MAX_FORM_BYTES): Promise<URLSearchParams | null> {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== FORM_CONTENT_TYPE) return null;

  const body = await readBodyWithin(request, maxBytes);
  if (body === null) return null;

  return new URLSearchParams(new TextDecoder().decode(body));
}

/** A one-button form. Every value is escaped, and none of them is markup. */
function form(action: string, fields: Record<string, string>, label: string): string {
  const hidden = Object.entries(fields)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
    )
    .join("");
  return `<form method="post" action="${escapeHtml(action)}">${hidden}<button type="submit">${label}</button></form>`;
}

function actions(inner: string): string {
  return `<div class="actions">\n    ${inner}\n  </div>`;
}

function codeDetail(userCode: string): string {
  return `  <div class="code">${escapeHtml(userCode)}</div>`;
}

/**
 * The page that asks for a code, with an optional line saying why it is being
 * asked again.
 *
 * What was submitted is deliberately not put back in the field. Nothing a
 * visitor types reaches this page's markup, which makes "the code cannot carry
 * anything" a property of the page rather than of the escaping being right, and
 * a ten-letter code is not worth weakening that to save retyping.
 */
function codeEntry(status: number, note?: string): Response {
  const message = note === undefined ? ENTER_CODE.message : `${note} ${ENTER_CODE.message}`;
  return page({ ...ENTER_CODE, message, actions: actions(codeForm()) }, status);
}

/**
 * The one field, and nothing else.
 *
 * `autocapitalize` and the uppercasing in the stylesheet are for the phone this
 * is most often typed into; neither is what makes a lowercase code work, since
 * `normalizeUserCode` folds case and trims whitespace on the way in. `required`
 * is what stops an empty submission bouncing off the same page with nothing to
 * say, and it is markup rather than script — this page has no JavaScript and
 * gains none here.
 */
function codeForm(): string {
  return (
    `<form method="get" action="${APPROVAL_PREFIX}">` +
    `<input type="text" name="${USER_CODE_PARAM}" placeholder="WDJBM-JHTQR" aria-label="Device code"` +
    ` autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false"` +
    ` autofocus required>` +
    `<button type="submit">Continue</button></form>`
  );
}

/** Every page is `no-store`: none of them is the same twice. */
function page(copy: BrandPage, status: number): Response {
  return new Response(brandPageHtml(copy), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

const CHOOSE: BrandPage = {
  title: "Sign in to OpenArtifacts",
  heading: "Sign in to OpenArtifacts.",
  message: "Choose Google or GitHub to continue.",
};

const CONFIRM: BrandPage = {
  title: "Confirm approval",
  heading: "Approve this code?",
  /** Always replaced with the address that was proved; never rendered as it is. */
  message: "",
};

const APPROVED: BrandPage = {
  title: "Device approved",
  heading: "Approved.",
  message:
    "Your terminal is finishing up now, and you can close this page. It keeps the token from here on, so you will not be asked again on this machine.",
  actions: ABOUT_LINK,
};

const DENIED: BrandPage = {
  title: "Device denied",
  heading: "Denied.",
  message:
    "That code is now dead and the terminal waiting on it has been told so. Nothing was approved and no token was issued. If the request was not yours, there is nothing else to do.",
  actions: ABOUT_LINK,
};

const ENTER_CODE: BrandPage = {
  title: "Approve a device",
  heading: "Enter your code.",
  /** Always rendered with the form as its actions, and sometimes with a note. */
  message:
    "Your terminal is waiting on a short code. Type it in exactly as it appears there. Continue to create your free account or sign in.",
};

const CODE_GONE: BrandPage = {
  title: "Code expired",
  heading: "That code is no longer waiting.",
  message:
    "It expired, or it has already been approved. Run the command again in your terminal to get a fresh one.",
  actions: ABOUT_LINK,
};

const EXPIRED: BrandPage = {
  title: "Approval expired",
  heading: "That took too long.",
  message:
    "This approval has to finish before the code your terminal printed expires. Open the link from your terminal again and sign in.",
  actions: ABOUT_LINK,
};

const DECLINED: BrandPage = {
  title: "Sign-in declined",
  heading: "Nothing was approved.",
  message:
    "You cancelled at your provider, so no account was created and your terminal is still waiting. Open the link again if you meant to approve it.",
  actions: ABOUT_LINK,
};

const UNVERIFIED: BrandPage = {
  title: "Email not verified",
  heading: "We can’t use that address.",
  message:
    "Your provider did not confirm that it verified an email address for you. Verify your address with them and try again, or approve with the other provider.",
  actions: ABOUT_LINK,
};

const EMAIL_CLAIMED: BrandPage = {
  title: "Address already claimed",
  heading: "That address is already in use.",
  message:
    "Another sign-in on this provider already uses this email address, so it cannot be moved to a new one here. If the address was recently reassigned to you, the account behind it belongs to someone else. Approve with your other provider, or ask the operator.",
  actions: ABOUT_LINK,
};

const NOT_CONFIGURED: BrandPage = {
  title: "Approval unavailable",
  heading: "Approval isn’t set up here.",
  message:
    "This deployment has no sign-in provider configured, so it cannot create accounts. Documents it already serves are unaffected. Its operator can configure one.",
  actions: ABOUT_LINK,
};

const NOT_FOUND: BrandPage = {
  title: "Page unavailable",
  heading: "There’s nothing here.",
  message: "Check the address your terminal printed and open it again.",
  actions: ABOUT_LINK,
};

const BROKEN: BrandPage = {
  title: "Approval temporarily unavailable",
  heading: "We can’t finish that right now.",
  message:
    "Something went wrong on our end and nothing was approved. Open the link from your terminal again in a moment.",
  actions: ABOUT_LINK,
};
