import { api, ApiError } from './api.js'
import { OBJECT_ID } from './path-id.js'

/** An exchange account ID (a MongoDB ObjectId), as list_exchanges returns it. */
export { OBJECT_ID }

// How many candidate accounts an EXCHANGE_AMBIGUOUS message names, and how much of each label.
const MAX_CANDIDATES = 10
const MAX_LABEL = 60

/**
 * The names an account answers to. GET /api/exchanges returns the caller's own connections as
 * Payload docs: `name` is the platform (the ccxt slug, e.g. "bybit"), `accountLabel` the user's
 * nickname ("Bybit Main") and `exchangeSlug` the identifier webhooks use ("bybit-main"). The web
 * route sends no `platform` field; it is read too, for other response shapes.
 */
function namesOf(account: any): string[] {
  return [account?.name, account?.platform, account?.accountLabel, account?.exchangeSlug]
    .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    .map((x) => x.trim().toLowerCase())
}

function describeCandidate(account: any): string {
  const id = String(account.id || account._id)
  const label = String(account.accountLabel || account.name || account.platform || '').slice(0, MAX_LABEL)
  const platform = account.name || account.platform
  const paper = account.isPaper === true || account.isPaper === 'true'
  return `${id} (${[label, platform !== label ? platform : undefined, paper ? 'paper' : 'live'].filter(Boolean).join(', ')})`
}

/**
 * The exchange account ID for an `exchange` value an agent passed: an account ID passes through
 * unchanged (no call); anything else is a platform name, account label or exchange slug, matched
 * case-insensitively against the caller's accounts (GET /api/exchanges) and accepted only when
 * exactly one account matches. A paper and a live account on the same platform both answer to
 * the platform name, so that is refused (EXCHANGE_AMBIGUOUS, naming each candidate's ID, label,
 * platform and paper/live) rather than guessed; no match is EXCHANGE_NOT_FOUND. The list carries
 * no credentials (Payload leaves them out of that route), and none are put in a message.
 */
export async function resolveExchangeId(value: string): Promise<string> {
  const wanted = value.trim()
  if (OBJECT_ID.test(wanted)) return wanted
  const data = await api<any>('/api/exchanges')
  const accounts: any[] = Array.isArray(data?.docs) ? data.docs : Array.isArray(data?.exchanges) ? data.exchanges : []
  const key = wanted.toLowerCase()
  const hits = accounts.filter((e) => (e?.id || e?._id) && namesOf(e).includes(key))
  if (hits.length === 1) return String(hits[0].id || hits[0]._id)
  if (!hits.length) {
    throw new ApiError(400, 'EXCHANGE_NOT_FOUND', `No connected exchange account matches "${wanted.slice(0, MAX_LABEL)}". Pass an account ID, platform name, account label or exchange slug from list_exchanges.`, false)
  }
  const listed = hits.slice(0, MAX_CANDIDATES).map(describeCandidate).join('; ')
  const more = hits.length > MAX_CANDIDATES ? `; and ${hits.length - MAX_CANDIDATES} more (see list_exchanges)` : ''
  throw new ApiError(400, 'EXCHANGE_AMBIGUOUS', `${hits.length} exchange accounts match "${wanted.slice(0, MAX_LABEL)}": ${listed}${more}. Pass one account ID.`, false)
}
