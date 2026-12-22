import { loadConfig, reloadConfig, saveConfig, isAuthenticated, withConfigLock, type McpConfig } from './config.js'
import { requestContext } from './request-context.js'
import { baseUrlRefusal, sameApiOrigin, trustedApiOrigin, unusableTokenReason } from './base-url.js'

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryable: boolean = false,
    public retryAfterMs?: number,
    // The parsed JSON error body, for callers that read structured fields (e.g. the
    // Strategy Lab quote_changed envelope). Never dumped into the generic error text.
    public details?: Record<string, unknown>,
    // Extra structured fields to show the agent next to code/message (withErrorHandling
    // adds them to the error object). Callers put only allowlisted, shape-checked values
    // here; never a raw server body.
    public fields?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

const MAX_RETRIES = 2

const SAFE_ERROR_CODE = /^[a-z0-9_]{1,64}$/i

/**
 * Why `path` is not a well-formed API path, or undefined when it is. api() refuses to send one
 * that is not, however it was built: it must start with /api/, and its path part (before the
 * "?") may have no whitespace, no empty, "." or ".." segment, no backslash and no encoded ".",
 * "/", "\" or "%" (%2e, %2f, %5c, %25 in either case). Anywhere: no control character, no
 * trailing whitespace (URL parsing drops it), no "#" (no call site sends a fragment) and at most
 * one "?" (it starts the query; query values are encoded, so a second one is never part of one).
 * The query is otherwise not checked: an encoded value there is normal (e.g. symbol=BTC%2FUSDT).
 */
export function unsafePathReason(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.startsWith('/api/')) return 'it does not start with /api/'
  if (/\p{Cc}/u.test(path)) return 'it contains a control character'
  if (path !== path.trimEnd()) return 'it ends with whitespace'
  if (path.includes('#')) return 'it contains a "#"'
  const [pathPart, ...query] = path.split('?')
  if (query.length > 1) return 'it contains more than one "?"'
  if (/\s/u.test(pathPart)) return 'it contains whitespace'
  if (pathPart.includes('\\')) return 'it contains a backslash'
  if (/%(?:2e|2f|5c|25)/i.test(pathPart)) return 'it contains an encoded ".", "/", "\\" or "%"'
  for (const segment of pathPart.split('/').slice(1)) {
    if (segment === '') return 'it has an empty segment'
    if (segment === '.' || segment === '..') return 'it has a "." or ".." segment'
  }
  return undefined
}

/**
 * Whether `res` is a redirect (3xx other than 304). Every request is sent with redirect: 'manual',
 * so none is followed. A 304 is not a redirect; no request here sends a conditional header, so
 * one is reported like any other unexpected status.
 */
export function isRedirect(res: Response): boolean {
  return typeof res.status === 'number' && res.status >= 300 && res.status < 400 && res.status !== 304
}

// The longest host a redirect error names.
const MAX_HOST = 100

/**
 * The error for a redirect answer. The TradeStaq API does not redirect its routes, so a redirect
 * means the base URL points at the wrong place (another host, http instead of https, a path).
 * The request is not repeated at the new location; the message names only the host the redirect
 * points to (no path, query or header).
 */
export function redirectError(res: Response, requestUrl: string): ApiError {
  const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null
  let host = ''
  try {
    if (location) host = new URL(location, requestUrl).host
  } catch {
    // An unparseable Location: no host to name.
  }
  const target = host ? ` to ${host.length > MAX_HOST ? `${host.slice(0, MAX_HOST)}…` : host}` : ''
  // Not read, so the connection is released.
  res.body?.cancel().catch(() => {})
  return new ApiError(
    res.status,
    'UNEXPECTED_REDIRECT',
    `The TradeStaq API answered with a redirect (HTTP ${res.status})${target}, which is not followed. Check the API base URL (TRADESTAQ_BASE_URL, or baseUrl in ~/.tradestaq/mcp-config.json; the default is https://www.tradestaq.com).`,
    false,
  )
}

/** A server-provided error code safe to put in front of the agent: a short identifier, nothing else. */
export function isSafeErrorCode(code: unknown): code is string {
  return typeof code === 'string' && SAFE_ERROR_CODE.test(code)
}

// Backoff between retries. Skipped under Vitest so the test suite stays fast
// while production still waits out rate limits / transient 5xx.
function sleep(ms: number): Promise<void> {
  if (ms <= 0 || process.env.VITEST) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Rotate the (short-lived, ~60 min) OAuth access token this long before it expires.
const REFRESH_SKEW_MS = 5 * 60 * 1000
// The refresh request runs while holding the cross-process config lock, so it must end
// well before the lock counts as stale (30s, config.ts).
const REFRESH_TIMEOUT_MS = 15_000

/**
 * An access token that can be sent as it is: present, not the one the server just refused,
 * and not within REFRESH_SKEW_MS of its expiry.
 */
function hasFreshAccessToken(config: McpConfig, refusedToken?: string): boolean {
  if (!config.token || config.token === refusedToken) return false
  return !config.tokenExpiresAt || config.tokenExpiresAt - Date.now() > REFRESH_SKEW_MS
}

// Exchange the stored refresh token for a fresh access+refresh pair (OAuth 2.1
// rotation, RFC 9700). stdio-only — hosted sessions never touch the shared file
// token. Returns true when the config now holds a usable access token: a new one,
// or one another process put there first.
//
// Refresh tokens are single-use: the server treats one presented twice as theft and
// revokes the whole token family, signing out every copy of this server. Two guards:
//
// - Within a process, concurrent callers (the client runs tool calls in parallel, e.g.
//   check_auth beside list_bots) share one refresh (single-flight).
// - Across processes sharing ~/.tradestaq/mcp-config.json (an interactive session plus
//   headless `claude -p` runs), the refresh runs under a lockfile, and re-reads the file
//   inside it: if another process already rotated the pair, this one uses that pair and
//   sends nothing, instead of the used refresh token it still holds in memory.
//
// `refusedToken`: the access token the server just answered 401 for. It does not count as
// usable even while its expiry is still ahead.
let refreshInFlight: Promise<boolean> | null = null
function oauthRefresh(refusedToken?: string): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = oauthRefreshLocked(refusedToken).finally(() => {
      refreshInFlight = null
    })
  }
  return refreshInFlight
}

async function oauthRefreshLocked(refusedToken?: string): Promise<boolean> {
  try {
    return await withConfigLock(() => oauthRefreshOnce(refusedToken))
  } catch {
    // No lock in time (another process is stuck mid-refresh) or the lockfile can't be
    // created. Never refresh without it: the other process may be sending this same refresh
    // token. Use whatever the file holds now; the next call tries again.
    return hasFreshAccessToken(reloadConfig(), refusedToken)
  }
}

// Runs holding the config lock.
async function oauthRefreshOnce(refusedToken?: string): Promise<boolean> {
  // The file, not this process's cached copy, is the truth here: another process may have
  // rotated the pair since this one cached it (our refresh token is then already used).
  const config = reloadConfig()
  if (hasFreshAccessToken(config, refusedToken)) return true
  if (!config.refreshToken || !config.oauthClientId) return false
  // The refresh token is sent only to an allowed API origin (base-url.ts), and only to the one
  // its OAuth client was registered with: a base URL changed since (set_token's baseUrl, an
  // environment override, a hand-edited file) never receives it. Nothing is cleared: the pair
  // may still be good for its own server; the call then ends in AUTH_EXPIRED.
  const origin = trustedApiOrigin(config.baseUrl)
  if (!origin || !sameApiOrigin(config.oauthClientIdForBaseUrl, config.baseUrl)) return false
  const sentRefreshToken = config.refreshToken
  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: sentRefreshToken,
      client_id: config.oauthClientId,
    })
    const res = await fetch(`${origin}/api/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      // A redirect is not followed: it is not ok, so no refresh happens (and nothing is cleared).
      redirect: 'manual',
    })
    if (!res.ok) {
      // invalid_grant → the refresh token is expired, revoked, or reuse-detected.
      // Clear stored tokens so the next call cleanly prompts re-authentication
      // instead of retrying a dead token forever.
      // Only while the stored refresh token is still the one refused: if the file changed
      // meanwhile (a sign-in, or a copy of this server without the lock), those tokens stand.
      if (res.status === 400 || res.status === 401) {
        const c = reloadConfig()
        if (c.refreshToken === sentRefreshToken) {
          saveConfig({ ...c, token: undefined, tokenExpiresAt: undefined, refreshToken: undefined, refreshExpiresAt: undefined })
          return false
        }
        return hasFreshAccessToken(c, refusedToken)
      }
      return false
    }
    const data = (await res.json().catch(() => ({}))) as any
    if (!data.access_token) return false
    // Re-read so fields written meanwhile (e.g. a cached OAuth client) are kept.
    const c = reloadConfig()
    saveConfig({
      ...c,
      token: data.access_token,
      tokenExpiresAt: Date.now() + (data.expires_in || 3600) * 1000,
      // Rotation: store the NEW refresh token; fall back to the one sent only if
      // the server didn't rotate (shouldn't happen, but don't lose the session).
      refreshToken: data.refresh_token || sentRefreshToken,
      refreshExpiresAt: Date.now() + 30 * 24 * 3600 * 1000,
    })
    return true
  } catch {
    return false
  }
}

async function refreshTokenIfNeeded(): Promise<void> {
  // Hosted (per-request bearer) sessions never refresh or write the shared file
  // token — that bearer is owned by the client connector's OAuth flow, and
  // writing it to the shared config would leak it across sessions.
  if (requestContext.getStore()) return
  let config = loadConfig()
  // A missing or expiring token in this process's cached copy: look at the file first.
  // Another process sharing it may have signed in or rotated the tokens since. This is
  // also what api() reads before it throws AUTH_EXPIRED for a missing token.
  if (!hasFreshAccessToken(config)) config = reloadConfig()
  if (!config.token) return

  // OAuth path: rotate via the refresh token when the (short-lived, ~60min)
  // access token is within 5 minutes of expiry or already expired.
  if (config.refreshToken) {
    if (hasFreshAccessToken(config)) return
    await oauthRefresh()
    return
  }

  // A token without a refresh token (one stored by set_token) is sent as it is until the server
  // refuses it. There is no other renewal: the POST /api/users/refresh-token older versions sent
  // here went to a route the server does not have (Payload's REST API is under /api/payload/).
}

/**
 * stdio, after the server refused `refused` for good (a 401 without a code of its own, after
 * the one renewal attempt): remove it when it cannot be renewed, i.e. no refresh token is
 * stored (a set_token token, or one from the email/password tool older versions had).
 * Otherwise `authenticate` would answer "Already authenticated" for a token the server refuses.
 * Only while the file still holds that token: a sign-in meanwhile stands. With a refresh token
 * nothing is removed here: a refused refresh already cleared the pair (oauthRefreshOnce), and
 * any other failure (network, the lock) leaves it for the next call to renew.
 */
async function forgetRefusedToken(refused: string): Promise<void> {
  try {
    await withConfigLock(async () => {
      const c = reloadConfig()
      if (c.token === refused && !c.refreshToken) {
        saveConfig({ ...c, token: undefined, tokenExpiresAt: undefined })
      }
    })
  } catch {
    // No lock in time, or the file can't be written: leave it as it is.
  }
}

/**
 * Whether a call can be made right now, judged the way api() makes one. Hosted: this
 * request carries a bearer (the shared file token is never consulted). Stdio: the stored
 * token after the same proactive refresh api() does first, so an access token that expired
 * overnight while its refresh token is still good is rotated here, instead of reading as
 * "not authenticated" while every other tool goes on working.
 */
export async function hasUsableToken(): Promise<boolean> {
  const store = requestContext.getStore()
  if (store) return !!store.token
  await refreshTokenIfNeeded()
  return isAuthenticated()
}

// Parse a Retry-After header (integer seconds form) into milliseconds, capped.
// Guarded so test mocks without a real Headers object don't blow up.
function parseRetryAfter(res: Response): number | undefined {
  const headers = res.headers
  if (!headers || typeof headers.get !== 'function') return undefined
  const raw = headers.get('retry-after')
  if (!raw) return undefined
  const secs = Number(raw)
  return Number.isFinite(secs) && secs >= 0 ? Math.min(secs * 1000, 30_000) : undefined
}

/**
 * A fetch error message as the agent may see it: the token and anything after "Bearer" are
 * replaced, and it is capped. fetch and undici can quote a header value in an error.
 */
function redactCredentials(message: unknown, token: string): string {
  let text = typeof message === 'string' ? message : 'unknown error'
  if (token) text = text.split(token).join('[redacted]')
  text = text.replace(/bearer[\s\S]*/i, 'Bearer [redacted]')
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

export interface ApiOptions {
  method?: string
  body?: unknown
  /** Abort after this many ms (default 30s). */
  timeout?: number
  /**
   * false: send the request exactly ONCE. No retry on a timeout, 429, 5xx or network error,
   * and every error it throws has retryable: false, so the agent is never told to retry
   * either. For non-idempotent writes (closing a position, creating a bot), where a resend
   * after a timeout or a gateway 5xx can repeat an action the server already carried out.
   * The one 401 -> token refresh -> resend still happens: a 401 means the server did nothing.
   */
  retry?: boolean
  /** Extra request headers. They never replace Authorization, Content-Type or X-MCP-Source. */
  headers?: Record<string, string>
}

// Headers api() always sets itself; a caller's `headers` cannot replace them.
const FIXED_HEADERS = new Set(['authorization', 'content-type', 'x-mcp-source'])

function extraHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!FIXED_HEADERS.has(name.toLowerCase())) out[name] = value
  }
  return out
}

export async function api<T = unknown>(
  path: string,
  options: ApiOptions = {},
): Promise<T> {
  // Checked before anything else (no token refresh, no request) for every call site.
  const unsafe = unsafePathReason(path)
  if (unsafe) {
    throw new ApiError(400, 'INVALID_REQUEST_PATH', `Request not sent: the API path is malformed (${unsafe}). Check the identifiers passed to this tool.`, false)
  }
  // The token goes only to an allowed API origin (base-url.ts), whatever the config holds: set
  // there by set_token, an environment variable or a hand edit. Checked before the token refresh
  // too, which sends the refresh token to the same base URL.
  const notAllowed = (baseUrl: unknown) => new ApiError(400, 'BASE_URL_NOT_ALLOWED', `Request not sent. ${baseUrlRefusal(baseUrl)}`, false)
  if (!trustedApiOrigin(loadConfig().baseUrl)) throw notAllowed(loadConfig().baseUrl)
  const store = requestContext.getStore()
  // Stdio mode: proactively rotate BEFORE reading the token, so an expired
  // access token is refreshed rather than sent stale. No-op when a per-request
  // store is present (hosted connectors own their own refresh).
  if (!store) await refreshTokenIfNeeded()

  const config = loadConfig()
  // Checked again on the config the token is read from (the refresh may have re-read the file).
  const origin = trustedApiOrigin(config.baseUrl)
  if (!origin) throw notAllowed(config.baseUrl)
  // Hosted mode (store present): use THIS request's bearer only — never fall
  // back to the shared file token, or one session would borrow another's auth.
  // Stdio mode (no store): the file token, exactly as before.
  let token = store ? store.token : config.token
  if (!token) {
    throw new ApiError(401, 'AUTH_EXPIRED', store
      ? 'Not authenticated. This hosted TradeStaq MCP server expects a bearer token from your client connector — authorize the TradeStaq connector (OAuth) so it attaches one per request.'
      : 'Not authenticated. Sign in with `authenticate` (browser sign-in) or `set_token` (an access token you already hold), then try again.')
  }

  // Built from the origin checked above, never the raw base URL. A redirect is never followed
  // (redirect: 'manual' below), so the request cannot be moved to another host either.
  const url = `${origin}${path}`
  // retry: false → one send. Its errors are never retryable (below), so the loop only goes
  // round again for the 401 refresh resend.
  const retry = options.retry !== false
  let lastErr: ApiError | undefined
  let recovered401 = false

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0 && lastErr) {
      // Honor server Retry-After when present, else exponential backoff (1s, 2s) capped at 8s.
      const backoff = lastErr.retryAfterMs ?? Math.min(1000 * 2 ** (attempt - 1), 8000)
      await sleep(backoff)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeout ?? 30_000)

    try {
      // A token fetch would refuse in a header (a line break, a space, a control character) is
      // refused here instead: fetch's own "invalid header value" error quotes the whole header.
      const unusable = unusableTokenReason(token)
      if (unusable) {
        throw new ApiError(401, 'AUTH_EXPIRED', store
          ? `The bearer token of this request cannot be used (${unusable}). Re-authorize the TradeStaq connector in your MCP client.`
          : `The stored token cannot be used (${unusable}), so nothing was sent. Sign in again with \`authenticate\` (browser sign-in) or \`set_token\`.`,
          false)
      }
      const res = await fetch(url, {
        method: options.method ?? 'GET',
        headers: {
          ...extraHeaders(options.headers),
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-MCP-Source': 'tradestaq-mcp',
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        // Never followed: a redirect is refused below (redirectError), not retried.
        redirect: 'manual',
      })

      if (isRedirect(res)) throw redirectError(res, url)

      // Parse the body defensively. A proxy or gateway can return HTML/text
      // (e.g. a 502 page) where we expect JSON; never let a parse failure
      // bubble up mislabeled as a NETWORK_ERROR.
      let data: any = {}
      let parseOk = true
      try {
        data = await res.json()
      } catch {
        parseOk = false
      }

      if (!res.ok) {
        const retryable = retry && (res.status === 429 || res.status >= 500)
        const retryAfterMs = retryable ? parseRetryAfter(res) : undefined

        // OAuth insufficient_scope (RFC 6749 §5.2). The server-provided
        // `scope` and `error_description` fields end up in LLM context
        // verbatim, so treat them as untrusted: (1) only accept known scope
        // tokens, (2) drop `error_description` entirely to avoid
        // prompt-injection into the agent. Guidance to the agent is
        // phrased as user-surface advice, not as imperative tool calls.
        if (res.status === 403 && parseOk && data?.error === 'insufficient_scope') {
          const KNOWN = new Set(['mcp:read', 'mcp:paper', 'mcp:live', 'mcp:share', 'mcp'])
          const rawScope = typeof data?.scope === 'string' ? data.scope.split(/\s+/).filter(Boolean) : []
          const safeScope = rawScope.find((s: string) => KNOWN.has(s)) || 'a broader scope'
          throw new ApiError(
            403,
            'INSUFFICIENT_SCOPE',
            `This action requires ${safeScope === 'a broader scope' ? safeScope : `the '${safeScope}' OAuth scope`}. The current token does not grant it. Surface this to the user — do not re-authenticate without explicit user approval, since broader scopes expand what automated tools can do on their account.`,
            false,
          )
        }

        // The machine-readable code: `error.code` (nested envelope) or a top-level `code`
        // (e.g. the Strategy Lab basket 400s). It reaches the agent's context, so only a
        // short identifier is accepted; anything else falls back to HTTP_<status>.
        const serverCode = parseOk ? [data?.error?.code, data?.code].find(isSafeErrorCode) : undefined

        // A 401 without a code of its own means the sign-in was refused: no token, or one
        // that is expired or revoked (GET /api/bots and /api/exchanges answer
        // {message:'Unauthorized'} rather than an empty list). Reported as AUTH_EXPIRED, the
        // code a missing token gets above, so the agent knows to sign in again instead of
        // reading it as an ordinary failure. Status stays 401, so the one refresh-and-resend
        // below still runs first. A 401 that names its own code keeps it: e.g. the exchange
        // markets route's `auth_error` is the EXCHANGE's API key being refused, not this sign-in.
        if (res.status === 401 && !serverCode) {
          throw new ApiError(401, 'AUTH_EXPIRED', store
            ? 'The TradeStaq API refused this request\'s bearer token (HTTP 401): it is missing, expired or revoked. Re-authorize the TradeStaq connector in your MCP client (OAuth) so it attaches a fresh token.'
            : 'The TradeStaq API refused the stored sign-in (HTTP 401): it is expired or revoked. Sign in again with `authenticate` (browser sign-in) or `set_token` (an access token you already hold), then try again.',
            false)
        }

        const code = serverCode ?? `HTTP_${res.status}`
        const message = parseOk
          ? (data?.error?.message ?? data?.error ?? data?.message ?? `API returned ${res.status}`)
          : `API returned ${res.status} with a non-JSON response`
        const details = parseOk && data && typeof data === 'object' && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : undefined
        throw new ApiError(res.status, code, message, retryable, retryAfterMs, details)
      }

      // 2xx with an unparseable body: treat empty/no-content as an empty
      // object (common for write endpoints); the caller reads fields defensively.
      return (parseOk ? data : {}) as T
    } catch (err) {
      const apiErr =
        err instanceof ApiError
          ? err
          : (err as Error).name === 'AbortError'
            ? new ApiError(408, 'TIMEOUT', 'Request timed out', retry)
            : new ApiError(0, 'NETWORK_ERROR', `Failed to reach TradeStaq API: ${redactCredentials((err as Error)?.message, token)}`, retry)

      // stdio: a 401 despite the proactive refresh (token revoked, clock skew,
      // or an expiry we missed). Another process sharing the config file may
      // already have rotated the pair: then the file holds a newer access token,
      // used as it is. Otherwise try ONE rotation (under the lock, which re-reads
      // the file again), then retry with the new token. Bounded by recovered401
      // so a persistently-rejected token can't loop. Only for a refused sign-in
      // (AUTH_EXPIRED): a 401 with its own code (an exchange API key refused) says
      // nothing about the TradeStaq token, so it is not renewed for one.
      if (apiErr.code === 'AUTH_EXPIRED' && !store && !recovered401) {
        recovered401 = true
        // A token from the file is used only while the file's base URL is still this origin.
        const onDisk = reloadConfig()
        if (hasFreshAccessToken(onDisk, token) && sameApiOrigin(onDisk.baseUrl, origin)) {
          token = onDisk.token!
          continue
        }
        if (onDisk.refreshToken && (await oauthRefresh(token))) {
          const after = loadConfig()
          const rotated = sameApiOrigin(after.baseUrl, origin) ? after.token : undefined
          if (rotated && rotated !== token) {
            token = rotated
            continue
          }
        }
      }

      // Retry transient failures (429 / 5xx / timeout / network) with backoff.
      if (retry && apiErr.retryable && attempt < MAX_RETRIES) {
        lastErr = apiErr
        continue
      }
      if (apiErr.code === 'AUTH_EXPIRED' && !store) await forgetRefusedToken(token)
      throw apiErr
    } finally {
      clearTimeout(timer)
    }
  }

  // Retries exhausted.
  throw lastErr ?? new ApiError(0, 'NETWORK_ERROR', 'Request failed after retries', retry)
}
