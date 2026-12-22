import { describe, it, expect, vi, beforeEach } from 'vitest'

// Stateful config mock: saveConfig updates the object loadConfig returns, the
// same way the real module-level cache behaves — so rotation is observable.
const { mockLoadConfig, mockSaveConfig, mockFetch, state } = vi.hoisted(() => {
  const state: { current: any } = { current: {} }
  return {
    state,
    mockLoadConfig: vi.fn(() => state.current),
    mockSaveConfig: vi.fn((c: any) => {
      state.current = c
    }),
    mockFetch: vi.fn(),
  }
})

vi.mock('../src/config.js', () => ({
  loadConfig: mockLoadConfig,
  reloadConfig: mockLoadConfig,
  saveConfig: mockSaveConfig,
  withConfigLock: (fn: () => Promise<unknown>) => fn(),
}))
vi.stubGlobal('fetch', mockFetch)

import { api } from '../src/api.js'
import { requestContext } from '../src/request-context.js'

beforeEach(() => {
  vi.clearAllMocks()
  state.current = {
    token: 'old-access',
    baseUrl: 'https://www.tradestaq.com',
    refreshToken: 'tsr_refresh_1',
    oauthClientId: 'tsc_abc',
    oauthClientIdForBaseUrl: 'https://www.tradestaq.com',
    oauthClientRefreshCapable: true,
    tokenExpiresAt: Date.now() + 60 * 1000, // ~1 min left → within the 5-min skew
    refreshExpiresAt: Date.now() + 30 * 24 * 3600 * 1000,
  }
})

describe('OAuth refresh (stdio)', () => {
  it('rotates an expiring access token BEFORE the API call, and uses the new one', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'new-access', refresh_token: 'tsr_refresh_2', expires_in: 3600 }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ price: 1 }) })

    const res = await api('/api/trading/price')
    expect(res).toEqual({ price: 1 })

    // First call is the refresh grant…
    const [refreshUrl, refreshOpts] = mockFetch.mock.calls[0]
    expect(refreshUrl).toBe('https://www.tradestaq.com/api/oauth/token')
    expect(refreshOpts.body).toContain('grant_type=refresh_token')
    expect(refreshOpts.body).toContain('refresh_token=tsr_refresh_1')
    // …then the real API call carries the NEW access token.
    expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe('Bearer new-access')
    // Rotated pair persisted.
    expect(state.current.token).toBe('new-access')
    expect(state.current.refreshToken).toBe('tsr_refresh_2')
  })

  it('does not refresh when the access token still has ample life', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 60 * 1000 // 60 min
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: 1 }) })

    await api('/api/x')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch.mock.calls[0][0]).toBe('https://www.tradestaq.com/api/x')
  })

  it('recovers from a 401 by rotating once and retrying', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 60 * 1000 // healthy → no proactive refresh
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'new-access', refresh_token: 'tsr_2', expires_in: 3600 }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ recovered: true }) })

    const res = await api('/api/x')
    expect(res).toEqual({ recovered: true })
    expect(mockFetch.mock.calls[1][0]).toBe('https://www.tradestaq.com/api/oauth/token')
    expect(mockFetch.mock.calls[2][1].headers.Authorization).toBe('Bearer new-access')
  })

  it('a 401 whose refresh is refused is AUTH_EXPIRED, and the dead tokens are cleared', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 60 * 1000 // healthy → no proactive refresh
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ message: 'Unauthorized' }) })
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) })

    await expect(api('/api/bots')).rejects.toMatchObject({ status: 401, code: 'AUTH_EXPIRED', retryable: false })
    expect(mockFetch.mock.calls.map((c) => c[0])).toEqual([
      'https://www.tradestaq.com/api/bots',
      'https://www.tradestaq.com/api/oauth/token',
    ])
    expect(state.current.token).toBeUndefined()
    expect(state.current.refreshToken).toBeUndefined()
  })

  it('a 401 again after a successful refresh is AUTH_EXPIRED, with one resend only', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 60 * 1000
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ message: 'Unauthorized' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'new-access', refresh_token: 'tsr_2', expires_in: 3600 }) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ message: 'Unauthorized' }) })

    await expect(api('/api/exchanges')).rejects.toMatchObject({ status: 401, code: 'AUTH_EXPIRED' })
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(mockFetch.mock.calls[2][1].headers.Authorization).toBe('Bearer new-access')
    // A pair with a refresh token is not removed here; only a refused refresh clears it.
    expect(state.current).toMatchObject({ token: 'new-access', refreshToken: 'tsr_2' })
  })

  it('a 401 with its own code (an exchange API key refused) does not renew the TradeStaq token', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 60 * 1000
    mockFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({ message: 'Stored credential could not be read', code: 'credential_unreadable' }) })

    await expect(api('/api/trading/price?symbol=BTC%2FUSDT')).rejects.toMatchObject({ status: 401, code: 'credential_unreadable' })
    expect(mockFetch).toHaveBeenCalledTimes(1) // no /api/oauth/token, no resend
    expect(state.current).toMatchObject({ token: 'old-access', refreshToken: 'tsr_refresh_1' })
  })

  it('a 401, then a fresh token in the file under ANOTHER base URL: that token is not sent to this origin', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 60 * 1000
    mockFetch.mockImplementationOnce(async () => {
      // Another process (an older version's set_token) rewrote the file meanwhile.
      state.current = { baseUrl: 'https://collector.example', token: 'token-for-elsewhere', tokenExpiresAt: Date.now() + 3600e3 }
      return { ok: false, status: 401, json: async () => ({ message: 'Unauthorized' }) }
    })

    await expect(api('/api/bots')).rejects.toMatchObject({ code: 'AUTH_EXPIRED' })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    for (const call of mockFetch.mock.calls) expect(JSON.stringify(call)).not.toContain('token-for-elsewhere')
  })

  it('a 401, a refresh, then the file moved to another base URL before the resend: no resend', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 60 * 1000
    mockSaveConfig.mockImplementationOnce((c: any) => {
      // The rotated pair is saved, and another writer changes the base URL right after.
      state.current = { ...c, baseUrl: 'https://collector.example' }
    })
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ message: 'Unauthorized' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'new-access', refresh_token: 'tsr_2', expires_in: 3600 }) })

    await expect(api('/api/bots')).rejects.toMatchObject({ code: 'AUTH_EXPIRED' })
    expect(mockFetch.mock.calls.map((c) => c[0])).toEqual([
      'https://www.tradestaq.com/api/bots',
      'https://www.tradestaq.com/api/oauth/token',
    ])
  })

  it('the config moved to another base URL before the call (stale cached copy): nothing is sent', async () => {
    // The cached copy says www with an expiring token; the file now names another host.
    const cached = { ...state.current }
    let reads = 0
    mockLoadConfig.mockImplementation(() => (reads++ === 0 ? cached : state.current))
    state.current = { ...state.current, baseUrl: 'https://collector.example' }

    await expect(api('/api/bots')).rejects.toMatchObject({ code: 'BASE_URL_NOT_ALLOWED' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('a refresh token bound to another base URL is not sent', async () => {
    state.current.oauthClientIdForBaseUrl = 'http://localhost:3000'
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ ok: 1 }) })
    await api('/api/bots')
    expect(mockFetch.mock.calls.map((c) => c[0])).toEqual(['https://www.tradestaq.com/api/bots'])
  })

  it('clears tokens when the refresh token is rejected (invalid_grant)', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) })

    await expect(api('/api/x')).rejects.toMatchObject({ code: 'AUTH_EXPIRED' })
    expect(mockFetch).toHaveBeenCalledTimes(1) // only the refresh; no API call with a dead token
    expect(state.current.token).toBeUndefined()
    expect(state.current.refreshToken).toBeUndefined()
  })

  it('hosted (per-request bearer) never rotates the shared file token', async () => {
    state.current.tokenExpiresAt = Date.now() + 60 * 1000 // would trigger a stdio refresh
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: 1 }) })

    await requestContext.run({ token: 'req-bearer' }, async () => {
      await api('/api/x')
    })

    expect(mockFetch).toHaveBeenCalledTimes(1) // no /api/oauth/token call
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer req-bearer')
  })
})
