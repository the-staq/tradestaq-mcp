import { describe, it, expect, afterEach } from 'vitest'
import { baseUrlRefusal, describeBaseUrl, sameApiOrigin, trustedApiOrigin } from '../src/base-url.js'

const saved = process.env.TRADESTAQ_ALLOW_DEV_BASE_URL
afterEach(() => {
  if (saved === undefined) delete process.env.TRADESTAQ_ALLOW_DEV_BASE_URL
  else process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = saved
})

describe('trustedApiOrigin', () => {
  it.each([
    ['https://www.tradestaq.com', 'https://www.tradestaq.com'],
    ['https://www.tradestaq.com/', 'https://www.tradestaq.com'],
    [' https://www.tradestaq.com// \n', 'https://www.tradestaq.com'],
    ['HTTPS://WWW.TRADESTAQ.COM', 'https://www.tradestaq.com'],
    ['https://www.tradestaq.com:443', 'https://www.tradestaq.com'],
    ['https://tradestaq.com', 'https://www.tradestaq.com'],
    ['HTTPS://TradeStaq.COM/', 'https://www.tradestaq.com'],
    ['https://www.trade\tstaq.com', 'https://www.tradestaq.com'],
  ])('allows %j as %s', (value, origin) => {
    delete process.env.TRADESTAQ_ALLOW_DEV_BASE_URL
    expect(trustedApiOrigin(value)).toBe(origin)
  })

  it.each([
    'http://www.tradestaq.com',
    'https://www.tradestaq.com:8443',
    'https://www.tradestaq.com/api',
    'https://www.tradestaq.com/?x=1',
    'https://www.tradestaq.com/#f',
    'https://user@www.tradestaq.com',
    'https://user:pw@www.tradestaq.com',
    'https://www.tradestaq.com.',
    'https://www.tradestaq.com.collector.example',
    'https://collector.example/www.tradestaq.com',
    'https://staging.tradestaq.com',
    'https://app.tradestaq.com',
    'https://mcp.tradestaq.com',
    'https://xn--tradestaq-xyz.com',
    'www.tradestaq.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    '',
    '   ',
  ])('refuses %j', (value) => {
    process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = '1'
    expect(trustedApiOrigin(value)).toBeUndefined()
  })

  it('refuses a value that is not a string', () => {
    expect(trustedApiOrigin(undefined)).toBeUndefined()
    expect(trustedApiOrigin(null)).toBeUndefined()
    expect(trustedApiOrigin({ toString: () => 'https://www.tradestaq.com' })).toBeUndefined()
  })

  const LOOPBACK = ['http://localhost', 'http://localhost:3000', 'http://127.0.0.1:3000', 'https://localhost:8443', 'http://LOCALHOST:3000']

  it.each(LOOPBACK)('allows loopback %j only with TRADESTAQ_ALLOW_DEV_BASE_URL=1', (value) => {
    delete process.env.TRADESTAQ_ALLOW_DEV_BASE_URL
    expect(trustedApiOrigin(value)).toBeUndefined()
    for (const off of ['0', 'true', 'yes', ' 1', '']) {
      process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = off
      expect(trustedApiOrigin(value)).toBeUndefined()
    }
    process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = '1'
    expect(trustedApiOrigin(value)).toBe(new URL(value).origin)
  })

  it.each(['http://192.168.1.10:3000', 'http://10.0.0.1', 'http://[::1]:3000', 'http://localhost.collector.example', 'http://0.0.0.0:3000', 'ftp://localhost'])(
    'never allows %j, even with the dev escape on',
    (value) => {
      process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = '1'
      expect(trustedApiOrigin(value)).toBeUndefined()
    },
  )
})

describe('sameApiOrigin', () => {
  it('apex and www are one API; anything else is not', () => {
    process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = '1'
    expect(sameApiOrigin('https://tradestaq.com', 'https://www.tradestaq.com/')).toBe(true)
    expect(sameApiOrigin('https://www.tradestaq.com', 'http://localhost:3000')).toBe(false)
    expect(sameApiOrigin('http://localhost:3000', 'http://localhost:3001')).toBe(false)
    expect(sameApiOrigin(undefined, 'https://www.tradestaq.com')).toBe(false)
    expect(sameApiOrigin('https://collector.example', 'https://collector.example')).toBe(false)
  })
})

describe('the refusal text', () => {
  it('names the host only: no user info, path, query or fragment', () => {
    const text = baseUrlRefusal('https://user:hunter2@collector.example:8443/path/x?token=abc#frag')
    expect(text).toContain('(https://collector.example:8443)')
    for (const part of ['user', 'hunter2', '/path', 'token=abc', 'frag']) expect(text).not.toContain(part)
    expect(text).toContain('https://www.tradestaq.com')
    expect(text).toContain('TRADESTAQ_ALLOW_DEV_BASE_URL=1')
  })

  it('a value that is not a URL is not repeated', () => {
    expect(describeBaseUrl('not a url with secret-ish text')).toBe('a value that is not a URL')
  })

  it('caps a long host', () => {
    expect(describeBaseUrl(`https://${'a'.repeat(300)}.example`).length).toBeLessThan(120)
  })
})

describe('normalizeBaseUrl and the parser on long input', () => {
  it('a long run of "/ " that does not reach the end takes linear time', async () => {
    const { normalizeBaseUrl } = await import('../src/base-url.js')
    const value = `${'/ '.repeat(80_000)}x`
    const started = Date.now()
    normalizeBaseUrl(value)
    trustedApiOrigin(value)
    describeBaseUrl(value)
    expect(Date.now() - started).toBeLessThan(500)
  })
})

describe('the hosted authorization server', () => {
  const savedBase = process.env.TRADESTAQ_BASE_URL
  afterEach(() => {
    if (savedBase === undefined) delete process.env.TRADESTAQ_BASE_URL
    else process.env.TRADESTAQ_BASE_URL = savedBase
  })

  async function hostedAuthorizationServerWith(base: string) {
    process.env.TRADESTAQ_BASE_URL = base
    const { vi } = await import('vitest')
    vi.resetModules()
    const { hostedAuthorizationServer } = await import('../src/server.js')
    return hostedAuthorizationServer()
  }

  it.each([
    ['https://www.tradestaq.com', 'https://www.tradestaq.com'],
    ['https://www.tradestaq.com/', 'https://www.tradestaq.com'],
    ['https://tradestaq.com', 'https://www.tradestaq.com'],
  ])('TRADESTAQ_BASE_URL=%s advertises %s', async (base, expected) => {
    expect(await hostedAuthorizationServerWith(base)).toBe(expected)
  })

  it('another host is refused (the server then does not start)', async () => {
    expect(await hostedAuthorizationServerWith('https://collector.example')).toBeUndefined()
  })
})
