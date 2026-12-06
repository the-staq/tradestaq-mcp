import { z } from 'zod'
import { ApiError } from './api.js'

// Identifiers placed in API paths. A value given to a tool reaches a /api/... path only
// through pathId(): it must match one strict shape first (letters, digits, "-" and "_" at
// most), and is then encoded as one path segment. api() checks every path again before
// sending it (see unsafePathReason in api.ts).

/** A record ID (a MongoDB ObjectId): 24 hexadecimal characters, either case. The one ObjectId pattern of this package. */
export const OBJECT_ID = /^[a-fA-F0-9]{24}$/
/**
 * A record ID or a slug, e.g. a strategy's "trade-wind": letters, digits, "-" and "_", 1 to 200
 * characters. A community strategy's slug is its name (up to 100 characters) plus a timestamp, and
 * a copy adds "-copy-" and another timestamp, so slugs can be well over 100 characters.
 */
const ID_OR_SLUG = /^[A-Za-z0-9_-]{1,200}$/

export type PathIdKind = 'id' | 'idOrSlug'

const PATTERN: Record<PathIdKind, RegExp> = { id: OBJECT_ID, idOrSlug: ID_OR_SLUG }
const EXPECTED: Record<PathIdKind, string> = {
  id: 'a 24-character hexadecimal ID',
  idOrSlug: 'an ID or a slug (letters, digits, "-" and "_", up to 200 characters)',
}

export const INVALID_IDENTIFIER = 'Invalid identifier'
// How much of a refused value the error shows, on one line.
const MAX_ECHO = 60

function shown(value: unknown): string {
  if (typeof value !== 'string') return value == null ? ' (none given)' : ` (got a ${typeof value})`
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  if (!flat) return ' (got an empty value)'
  return ` (got "${flat.length > MAX_ECHO ? `${flat.slice(0, MAX_ECHO)}…` : flat}")`
}

/** Whether `value` (trimmed) has the shape of `kind`. */
export function isPathId(value: unknown, kind: PathIdKind = 'id'): value is string {
  return typeof value === 'string' && PATTERN[kind].test(value.trim())
}

/**
 * `value` as one encoded path segment, after checking it has the shape of `kind` (trimmed).
 * Anything else is refused with INVALID_ARGUMENTS before a request is made; `field` names
 * the tool argument in the message.
 */
export function pathId(value: unknown, kind: PathIdKind = 'id', field = 'id'): string {
  const v = typeof value === 'string' ? value.trim() : ''
  if (!PATTERN[kind].test(v)) {
    throw new ApiError(400, 'INVALID_ARGUMENTS', `${INVALID_IDENTIFIER} for ${field}: expected ${EXPECTED[kind]}${shown(value)}.`, false)
  }
  return encodeURIComponent(v)
}

/**
 * The input schema of a tool argument that goes into a path: trimmed, and refused unless it has
 * the shape of `kind`. The MCP SDK checks it before the tool runs, and the client sees only this
 * message and the argument's name ("Invalid identifier: expected a 24-character hexadecimal ID at
 * botId"), so the message states the expected shape. It never repeats the value.
 */
export function pathIdSchema(kind: PathIdKind = 'id') {
  return z.string().trim().regex(PATTERN[kind], `${INVALID_IDENTIFIER}: expected ${EXPECTED[kind]}`)
}
