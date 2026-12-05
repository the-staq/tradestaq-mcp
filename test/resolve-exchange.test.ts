import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ApiError } from '../src/api.js'
import { OBJECT_ID, resolveExchangeId } from '../src/resolve-exchange.js'

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }))
vi.mock('../src/api.js', async (orig) => ({ ...(await orig<typeof import('../src/api.js')>()), api: mockApi }))

beforeEach(() => {
  vi.clearAllMocks()
})

const id = (n: number) => n.toString(16).padStart(24, '0')

async function refusal(value: string): Promise<ApiError> {
  const err = await resolveExchangeId(value).catch((e) => e)
  expect(err).toBeInstanceOf(ApiError)
  return err as ApiError
}

describe('resolveExchangeId', () => {
  it('passes an account ID through unchanged (any letter case, surrounding spaces trimmed) without a lookup', async () => {
    expect(await resolveExchangeId('6512ab34cd56ef7890abcdef')).toBe('6512ab34cd56ef7890abcdef')
    expect(await resolveExchangeId(' 6512AB34CD56EF7890ABCDEF ')).toBe('6512AB34CD56EF7890ABCDEF')
    expect(mockApi).not.toHaveBeenCalled()
    expect(OBJECT_ID.test('6512ab34cd56ef7890abcde')).toBe(false) // 23 chars
    expect(OBJECT_ID.test('6512ab34cd56ef7890abcdeg')).toBe(false) // not hex
  })

  it('counts an account that answers to the name twice (platform "bybit", label "Bybit") once', async () => {
    mockApi.mockResolvedValueOnce({ docs: [{ id: id(1), name: 'bybit', accountLabel: 'Bybit', exchangeSlug: 'bybit' }] })
    expect(await resolveExchangeId('BYBIT')).toBe(id(1))
  })

  it('reads the { exchanges } shape too, and skips docs without an id', async () => {
    mockApi.mockResolvedValueOnce({ exchanges: [{ name: 'okx' }, { _id: id(2), name: 'okx' }] })
    expect(await resolveExchangeId('okx')).toBe(id(2))
  })

  it('refuses an account label two accounts share, as EXCHANGE_AMBIGUOUS (400, not retryable)', async () => {
    mockApi.mockResolvedValueOnce({ docs: [
      { id: id(1), name: 'hyperliquid', accountLabel: 'Main' },
      { id: id(2), name: 'bitget', accountLabel: 'main', isPaper: 'true' },
    ] })
    const err = await refusal('Main')
    expect(err.code).toBe('EXCHANGE_AMBIGUOUS')
    expect(err.status).toBe(400)
    expect(err.retryable).toBe(false)
    expect(err.message).toContain(`${id(1)} (Main, hyperliquid, live)`)
    expect(err.message).toContain(`${id(2)} (main, bitget, paper)`)
  })

  it('names at most 10 candidates and counts the rest, with long labels cut', async () => {
    const docs = Array.from({ length: 13 }, (_, i) => ({ id: id(i + 1), name: 'bybit', accountLabel: `${'L'.repeat(100)}${i}`, isPaper: true }))
    mockApi.mockResolvedValueOnce({ docs })
    const err = await refusal('bybit')
    expect(err.code).toBe('EXCHANGE_AMBIGUOUS')
    expect(err.message).toMatch(/^13 exchange accounts match "bybit": /)
    expect(err.message).toContain(id(10))
    expect(err.message).not.toContain(id(11))
    expect(err.message).toContain('and 3 more (see list_exchanges)')
    expect(err.message).not.toContain('L'.repeat(61))
  })

  it('answers EXCHANGE_NOT_FOUND when nothing matches, including when the user has no accounts', async () => {
    mockApi.mockResolvedValueOnce({ docs: [{ id: id(1), name: 'bybit', accountLabel: 'Bybit Main' }] })
    expect((await refusal('Bybit Mai')).code).toBe('EXCHANGE_NOT_FOUND')

    mockApi.mockResolvedValueOnce({ docs: [] })
    expect((await refusal('bybit')).code).toBe('EXCHANGE_NOT_FOUND')
  })
})
