// Where a TradeStaq credential may be sent.
//
// The API base URL comes from TRADESTAQ_BASE_URL, `baseUrl` in ~/.tradestaq/mcp-config.json, or
// the `baseUrl` argument of set_token. Every request that carries a credential (an API call with
// the access token, a token refresh with the refresh token, the authenticate flow) goes to it, so
// it is checked against an allowlist where the credential is SENT, not only where the URL is set:
// a config file edited by hand, or written by an older version, is refused just the same.
//
// Allowed: the official TradeStaq API, https://www.tradestaq.com (the apex https://tradestaq.com,
// in any letter case, is read as www). For local development only, http(s)://localhost or
// http(s)://127.0.0.1 on any port, and only while TRADESTAQ_ALLOW_DEV_BASE_URL=1 is set in the
// server's environment: a tool argument can never add a host. The value must reduce to exactly
// one of these origins once parsed (surrounding whitespace and trailing "/" are ignored): any
// other scheme, host or port, and any path, query, fragment or user info, is refused.

export const OFFICIAL_API_ORIGINS: readonly string[] = ['https://www.tradestaq.com', 'https://tradestaq.com']
export const DEFAULT_BASE_URL = 'https://www.tradestaq.com'
/** Set to "1" to allow http(s)://localhost and http(s)://127.0.0.1 as the API base URL. */
export const DEV_BASE_URL_ENV = 'TRADESTAQ_ALLOW_DEV_BASE_URL'
const DEV_HOSTS = new Set(['localhost', '127.0.0.1'])

// The apex host (tradestaq.com) 301-redirects to www, and fetch/undici strips
// the Authorization header on that cross-origin redirect — so an apex baseUrl
// authenticates fine at the OAuth layer but every subsequent API call reaches
// the upstream with no bearer and 401s ("authenticated, but every tool fails").
// Force www so API calls stay same-origin and the bearer survives. Mirrors the
// www-forcing in the site's .well-known/oauth-* routes; a stray apex value from
// ANY source (stale config file, env override, user input) can no longer strip
// auth. Other hosts are left untouched here (whether one may be used is trustedApiOrigin's job).
// Leading whitespace and any trailing run of whitespace and "/" are dropped too (so the result
// is the same when normalized again): paths are appended as "/api/...", and "//api/..." gets a
// redirect, which requests do not follow. The result can be empty (e.g. only spaces); callers
// treat an empty base URL as none given (see baseUrlFrom in config.ts).
export function normalizeBaseUrl(url: string): string {
  return trimTrailing(url.trim().replace(/^https:\/\/tradestaq\.com/, 'https://www.tradestaq.com'))
}

/**
 * `s` without its trailing run of whitespace and "/". A loop, not a regex: /[\s/]+$/ backtracks
 * quadratically on a long run of "/ " that does not reach the end (seconds for 80 KB).
 */
function trimTrailing(s: string): string {
  let end = s.length
  while (end > 0 && (s[end - 1] === '/' || /\s/u.test(s[end - 1]))) end--
  return s.slice(0, end)
}

/** Whether TRADESTAQ_ALLOW_DEV_BASE_URL=1 is set (read on every call, never cached). */
export function devBaseUrlAllowed(): boolean {
  return process.env[DEV_BASE_URL_ENV] === '1'
}

function parse(baseUrl: unknown): URL | undefined {
  if (typeof baseUrl !== 'string') return undefined
  // Surrounding whitespace and trailing "/" are forgiven (and whatever the URL parser itself
  // drops, e.g. tabs); the result must still reduce to exactly an allowed origin.
  const value = trimTrailing(baseUrl.trim())
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/**
 * The origin a credential may be sent to for `baseUrl`, or undefined when `baseUrl` is not
 * allowed. Both official origins give https://www.tradestaq.com (the apex only redirects there,
 * and a redirect is never followed), in any letter case. Requests are built from this origin,
 * never from the raw string, and set_token stores it.
 */
export function trustedApiOrigin(baseUrl: unknown): string | undefined {
  const url = parse(baseUrl)
  if (!url) return undefined
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return undefined
  if (url.protocol === 'https:' && OFFICIAL_API_ORIGINS.includes(url.origin)) return DEFAULT_BASE_URL
  if (devBaseUrlAllowed() && (url.protocol === 'http:' || url.protocol === 'https:') && DEV_HOSTS.has(url.hostname)) {
    return url.origin
  }
  return undefined
}

/** Both allowed, and the same API (the apex and www are one). */
export function sameApiOrigin(a: unknown, b: unknown): boolean {
  const origin = trustedApiOrigin(a)
  return origin !== undefined && origin === trustedApiOrigin(b)
}

/** The longest token set_token and api() accept (TradeStaq tokens are far shorter). */
export const MAX_TOKEN_LENGTH = 8192

/**
 * Why `token` cannot be sent as a bearer token, or undefined when it can: it must be printable
 * ASCII with no space (what fetch accepts in a header, and what TradeStaq tokens are made of).
 * Checked before it goes into a header, so fetch never throws an "invalid header value" error
 * that quotes it. Never names the token.
 */
export function unusableTokenReason(token: string): string | undefined {
  if (!/^[\x21-\x7e]+$/.test(token)) return 'it contains spaces, line breaks or other characters a token cannot have'
  if (token.length > MAX_TOKEN_LENGTH) return `it is longer than ${MAX_TOKEN_LENGTH} characters`
  return undefined
}

/**
 * The refused base URL as an error may name it: its host only (no user info, path or query,
 * where a credential pasted into the URL would sit), capped.
 */
export function describeBaseUrl(baseUrl: unknown): string {
  const url = parse(baseUrl)
  if (!url) return 'a value that is not a URL'
  const host = url.host.length > 100 ? `${url.host.slice(0, 100)}…` : url.host
  return host ? `${url.protocol}//${host}` : `a ${url.protocol} URL`
}

/** Why a credential was not sent to `baseUrl`, and how to fix it. Never names a credential. */
export function baseUrlRefusal(baseUrl: unknown): string {
  return `The API base URL (${describeBaseUrl(baseUrl)}) is not an official TradeStaq API host, so nothing was sent to it: a TradeStaq token is only ever sent to ${DEFAULT_BASE_URL}. For local development, http://localhost or http://127.0.0.1 is allowed while ${DEV_BASE_URL_ENV}=1 is set in the MCP server's environment. Fix TRADESTAQ_BASE_URL or baseUrl in ~/.tradestaq/mcp-config.json (or remove it to use the default).`
}
