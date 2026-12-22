// set_token's baseUrl is stored the way loadConfig reads one: a trailing run of "/" and whitespace
// dropped and the apex host turned into www. The next request then goes to "/api/...", not
// "//api/...". A baseUrl that is empty once normalized is ignored (the current one is kept).
//
// Runs the real config, api and auth modules on a temp config dir (via HOME), and calls the tools
// through an MCP client. Requests go to a local HTTP server, or to a stubbed fetch for the
// www.tradestaq.com case; any other request is refused, so nothing reaches a real host.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

// authenticate and connect_exchange open a browser with execFile: never in tests.
const { mockExecFile } = vi.hoisted(() => ({ mockExecFile: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: mockExecFile }))

const TOKEN = 'set-token-test-access-token'
const ME = { id: 'u1', name: 'Test User', email: 'user@example.com', telegramLinked: false, tier: null }

// A local API: records each request and answers every one with the user profile.
const requests: string[] = []
const local = http.createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`)
  req.resume()
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(ME))
})
let localUrl = ''
// Requests anywhere but the local API are refused and recorded (a safety net: a wrong base URL in
// a test must never reach a real host).
const realFetch = globalThis.fetch
const blocked: string[] = []
function localOnlyFetch(url: string | URL, init?: RequestInit) {
  const target = String(url)
  if (localUrl && target.startsWith(`${localUrl}/`)) return realFetch(url, init)
  blocked.push(target)
  return Promise.reject(new TypeError('request blocked by the test'))
}

let home: string
const savedEnv = { HOME: process.env.HOME, TRADESTAQ_TOKEN: process.env.TRADESTAQ_TOKEN, TRADESTAQ_BASE_URL: process.env.TRADESTAQ_BASE_URL, TRADESTAQ_ALLOW_DEV_BASE_URL: process.env.TRADESTAQ_ALLOW_DEV_BASE_URL }
const configFile = () => path.join(home, '.tradestaq', 'mcp-config.json')

beforeAll(async () => {
  await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve))
  localUrl = `http://127.0.0.1:${(local.address() as AddressInfo).port}`
})
afterAll(() => {
  local.close()
})

beforeEach(() => {
  requests.length = 0
  blocked.length = 0
  vi.stubGlobal('fetch', vi.fn(localOnlyFetch))
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tradestaq-mcp-set-token-'))
  process.env.HOME = home
  delete process.env.TRADESTAQ_TOKEN
  delete process.env.TRADESTAQ_BASE_URL
  // The local API is on 127.0.0.1: a token may go there only with the dev escape on. The tests
  // of the allowlist itself (below) turn it off where they need to.
  process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = '1'
  if (os.homedir() !== home) throw new Error('HOME override not honored; refusing to touch the real config')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(home, { recursive: true, force: true })
  expect(blocked).toEqual([])
})

/** A fresh server process (own config cache) on the temp config dir, with an MCP client connected. */
async function connect() {
  vi.resetModules()
  const config = await import('../src/config.js')
  const { registerAuthTools } = await import('../src/tools/auth.js')
  // Never the real ~/.tradestaq.
  expect(config.configFilePath()).toBe(configFile())
  const server = new McpServer({ name: 'test-server', version: '0.0.1' }, { capabilities: {} })
  registerAuthTools(server, 'stdio')
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  await client.connect(clientSide)
  return { client, config }
}

async function setTokenThenCheckAuth(baseUrl: string | undefined) {
  const { client, config } = await connect()
  const set: any = await client.callTool({ name: 'set_token', arguments: baseUrl === undefined ? { token: TOKEN } : { token: TOKEN, baseUrl } })
  expect(set.isError).toBeFalsy()
  // check_auth sends GET /api/v1/user/me with the stored token and base URL (this process's cached copy).
  const check: any = await client.callTool({ name: 'check_auth', arguments: {} })
  await client.close()
  return { config, setText: set.content[0].text as string, text: check.content[0].text as string }
}

/** A config file from an earlier sign-in, pointing at the local API. */
function writeConfigFile(config: object) {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true, mode: 0o700 })
  fs.writeFileSync(configFile(), JSON.stringify(config), { mode: 0o600 })
}

/** Stub fetch (this case must not reach the real host); returns the URLs it was given. */
function stubFetch() {
  const urls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(String(url))
    return new Response(JSON.stringify(ME), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  return urls
}

describe('set_token with a baseUrl', () => {
  it.each([
    ['a trailing "/"', '/'],
    ['several trailing "/"', '//'],
    ['a trailing "/" and whitespace', '/ '],
    ['"/ /"', '/ /'],
    ['"/\\t/"', '/\t/'],
    ['"/ / /"', '/ / /'],
  ])('stores it without %s, and the next request path is /api/...', async (_name, suffix) => {
    const { config, text } = await setTokenThenCheckAuth(`${localUrl}${suffix}`)

    expect(requests).toEqual(['GET /api/v1/user/me'])
    expect(text.startsWith('Authenticated as Test User')).toBe(true)
    expect(config.loadConfig().baseUrl).toBe(localUrl)
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8'))).toMatchObject({ baseUrl: localUrl, token: TOKEN })
  })

  it.each([
    ['the apex host', 'https://tradestaq.com'],
    ['the apex host with a trailing "/"', 'https://tradestaq.com/'],
    ['www with a trailing "/"', 'https://www.tradestaq.com/'],
  ])('stores %s as https://www.tradestaq.com, and the next request path is /api/...', async (_name, baseUrl) => {
    const urls = stubFetch()

    const { config, text } = await setTokenThenCheckAuth(baseUrl)

    expect(urls).toEqual(['https://www.tradestaq.com/api/v1/user/me'])
    expect(new URL(urls[0]).pathname).toBe('/api/v1/user/me')
    expect(text.startsWith('Authenticated as Test User')).toBe(true)
    expect(config.loadConfig().baseUrl).toBe('https://www.tradestaq.com')
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8'))).toMatchObject({ baseUrl: 'https://www.tradestaq.com', token: TOKEN })
    expect(requests).toEqual([])
  })

  it('without a baseUrl keeps the stored base URL for the next call in the same process', async () => {
    writeConfigFile({ baseUrl: localUrl })
    const { config, setText, text } = await setTokenThenCheckAuth(undefined)

    expect(setText).toBe('Token saved. You can now use all TradeStaq tools.')
    expect(requests).toEqual(['GET /api/v1/user/me'])
    expect(text.startsWith('Authenticated as Test User')).toBe(true)
    expect(config.loadConfig().baseUrl).toBe(localUrl)
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8'))).toMatchObject({ baseUrl: localUrl, token: TOKEN })
  })

  it('without a baseUrl and no config file, the next call goes to the default base URL', async () => {
    const urls = stubFetch()
    const { config, text } = await setTokenThenCheckAuth(undefined)

    expect(urls).toEqual(['https://www.tradestaq.com/api/v1/user/me'])
    expect(text.startsWith('Authenticated as Test User')).toBe(true)
    expect(config.loadConfig().baseUrl).toBe('https://www.tradestaq.com')
    expect(requests).toEqual([])
  })

  it.each([
    ['a space', ' '],
    ['spaces and a tab', ' \t '],
    ['an empty string', ''],
    ['only "/"', '/'],
    ['"/" and spaces', ' / / '],
  ])('treats a baseUrl that is %s as none given: the stored base URL keeps working', async (_name, baseUrl) => {
    writeConfigFile({ baseUrl: localUrl })
    const { config, setText, text } = await setTokenThenCheckAuth(baseUrl)

    expect(setText).toContain('the API base URL was left unchanged')
    expect(requests).toEqual(['GET /api/v1/user/me'])
    expect(text.startsWith('Authenticated as Test User')).toBe(true)
    expect(config.loadConfig().baseUrl).toBe(localUrl)
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8'))).toMatchObject({ baseUrl: localUrl, token: TOKEN })
  })

  it('treats a whitespace-only baseUrl as none given with no config file: the default keeps working', async () => {
    const urls = stubFetch()
    const { config, text } = await setTokenThenCheckAuth('   ')

    expect(urls).toEqual(['https://www.tradestaq.com/api/v1/user/me'])
    expect(text.startsWith('Authenticated as Test User')).toBe(true)
    expect(config.loadConfig().baseUrl).toBe('https://www.tradestaq.com')
    // Nothing empty is stored.
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8')).baseUrl).toBe('https://www.tradestaq.com')
    expect(requests).toEqual([])
  })

  it('a later process reads the same base URL from the file', async () => {
    await setTokenThenCheckAuth(`${localUrl}/`)
    requests.length = 0
    const { client, config } = await connect()
    expect(config.loadConfig().baseUrl).toBe(localUrl)
    const check: any = await client.callTool({ name: 'check_auth', arguments: {} })
    await client.close()
    expect(check.content[0].text.startsWith('Authenticated as Test User')).toBe(true)
    expect(requests).toEqual(['GET /api/v1/user/me'])
  })
})

// ── Where a token may be sent (the allowlist in src/base-url.ts) ─────────────────────────────

const REFRESH = 'set-token-test-refresh-token'
const FOREIGN = 'https://collector.example'

/** Everything a tool or a log line said, to check that no credential is in it. */
function captureLogs() {
  const lines: string[] = []
  for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
  }
  return lines
}
function expectNoCredential(texts: string[]) {
  for (const text of texts) {
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(REFRESH)
  }
}

describe('set_token: a token is only sent to an official TradeStaq host', () => {
  it.each([
    ['another host', FOREIGN],
    ['another host with a path', `${FOREIGN}/api`],
    ['http on the official host', 'http://www.tradestaq.com'],
    ['another port on the official host', 'https://www.tradestaq.com:8443'],
    ['a path on the official host', 'https://www.tradestaq.com/api'],
    ['a query on the official host', 'https://www.tradestaq.com?x=1'],
    ['user info on the official host', 'https://user:secret@www.tradestaq.com'],
    ['a look-alike host', 'https://www.tradestaq.com.collector.example'],
    ['a trailing-dot host', 'https://www.tradestaq.com.'],
    ['a subdomain', 'https://staging.tradestaq.com'],
    ['the hosted MCP server (not an API)', 'https://mcp.tradestaq.com'],
    ['not a URL', 'www.tradestaq.com'],
    ['another scheme', 'file:///etc/passwd'],
  ])('refuses %s: nothing saved, nothing sent', async (_name, baseUrl) => {
    const logs = captureLogs()
    writeConfigFile({ baseUrl: 'https://www.tradestaq.com', token: 'earlier-token-value-1', refreshToken: REFRESH, oauthClientId: 'tsc_1', oauthClientIdForBaseUrl: 'https://www.tradestaq.com' })
    const before = fs.readFileSync(configFile(), 'utf-8')
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl } })
    await client.close()

    expect(res.isError).toBe(true)
    expect(res.content[0].text).toMatch(/^Token not saved\. The API base URL \(.*\) is not an official TradeStaq API host/)
    expect(fs.readFileSync(configFile(), 'utf-8')).toBe(before)
    expect(requests).toEqual([])
    expectNoCredential([res.content[0].text, ...logs])
    // The refusal names the host at most, never user info, a path or a query.
    expect(res.content[0].text).not.toContain('secret')
    expect(res.content[0].text).not.toContain('x=1')
  })

  it('refuses with no config file: no file is written', async () => {
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl: FOREIGN } })
    await client.close()
    expect(res.isError).toBe(true)
    expect(fs.existsSync(configFile())).toBe(false)
  })

  it('refuses when no baseUrl is given but the current one (a hand-edited file) is not allowed', async () => {
    writeConfigFile({ baseUrl: FOREIGN })
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN } })
    await client.close()
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('https://collector.example')
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8'))).toEqual({ baseUrl: FOREIGN })
  })

  it('a different allowed base URL drops the earlier browser sign-in (refresh token and OAuth client)', async () => {
    writeConfigFile({ baseUrl: 'https://www.tradestaq.com', token: 'earlier-token-value-1', refreshToken: REFRESH, refreshExpiresAt: Date.now() + 1e9, oauthClientId: 'tsc_1', oauthClientIdForBaseUrl: 'https://www.tradestaq.com', oauthClientRefreshCapable: true })
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl: localUrl } })
    await client.close()
    expect(res.isError).toBeFalsy()
    expect(res.content[0].text).toContain('whose refresh token was removed')
    const file = JSON.parse(fs.readFileSync(configFile(), 'utf-8'))
    expect(file).toMatchObject({ baseUrl: localUrl, token: TOKEN })
    for (const key of ['refreshToken', 'refreshExpiresAt', 'oauthClientId', 'oauthClientIdForBaseUrl', 'oauthClientRefreshCapable']) expect(file).not.toHaveProperty(key)
  })

  it('the same API: the browser sign-in\'s refresh token is removed (it would renew THAT session on a 401), its OAuth client is kept', async () => {
    writeConfigFile({ baseUrl: localUrl, token: 'browser-session-token-1', refreshToken: REFRESH, refreshExpiresAt: Date.now() + 1e9, oauthClientId: 'tsc_1', oauthClientIdForBaseUrl: localUrl, oauthClientRefreshCapable: true })
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl: `${localUrl}/` } })
    await client.close()
    expect(res.content[0].text).toBe('Token saved. You can now use all TradeStaq tools. It replaces the earlier browser sign-in, whose refresh token was removed.')
    const file = JSON.parse(fs.readFileSync(configFile(), 'utf-8'))
    expect(file).toMatchObject({ token: TOKEN, oauthClientId: 'tsc_1', oauthClientIdForBaseUrl: localUrl, oauthClientRefreshCapable: true })
    expect(file).not.toHaveProperty('refreshToken')
    expect(file).not.toHaveProperty('refreshExpiresAt')
  })

  it('a 401 for the new token is not "recovered" by renewing the replaced browser session', async () => {
    writeConfigFile({ baseUrl: localUrl, token: 'browser-session-token-1', refreshToken: REFRESH, oauthClientId: 'tsc_1', oauthClientIdForBaseUrl: localUrl })
    const { client, config } = await connect()
    await client.callTool({ name: 'set_token', arguments: { token: TOKEN } })
    await client.close()
    expect(config.loadConfig().refreshToken).toBeUndefined()
  })

  it.each([
    ['the apex in capitals', 'HTTPS://TRADESTAQ.COM'],
    ['mixed case', 'https://TradeStaq.com/'],
    ['www in capitals', 'HTTPS://WWW.TRADESTAQ.COM'],
  ])('stores %s as https://www.tradestaq.com (the checked origin, not the string given)', async (_name, baseUrl) => {
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl } })
    await client.close()
    expect(res.isError).toBeFalsy()
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8')).baseUrl).toBe('https://www.tradestaq.com')
  })

  it.each([
    ['a line break', 'abc\ndef-token-value'],
    ['a space', 'abc def-token-value'],
    ['a NUL', 'abc\u0000def-token-value'],
  ])('refuses a token with %s, without repeating it', async (_name, token) => {
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token } })
    await client.close()
    expect(res.isError).toBe(true)
    expect(res.content[0].text).not.toContain('def-token-value')
    expect(fs.existsSync(configFile())).toBe(false)
  })

  it('a baseUrl that differs from TRADESTAQ_BASE_URL (which takes precedence) is refused', async () => {
    process.env.TRADESTAQ_BASE_URL = 'https://www.tradestaq.com'
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl: localUrl } })
    const same: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl: 'https://tradestaq.com/' } })
    await client.close()
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('TRADESTAQ_BASE_URL is set')
    expect(same.isError).toBeFalsy()
  })

  it('a very long baseUrl is refused by the schema, quickly', async () => {
    const { client } = await connect()
    const started = Date.now()
    const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl: `${'/ '.repeat(40_000)}x` } })
    await client.close()
    expect(res.isError).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(fs.existsSync(configFile())).toBe(false)
  })
})

describe('the local development escape (TRADESTAQ_ALLOW_DEV_BASE_URL)', () => {
  it.each([
    ['unset', undefined],
    ['"0"', '0'],
    ['"true"', 'true'],
    ['"yes"', 'yes'],
  ])('%s: http://127.0.0.1 and http://localhost are refused', async (_name, value) => {
    if (value === undefined) delete process.env.TRADESTAQ_ALLOW_DEV_BASE_URL
    else process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = value
    const { client } = await connect()
    for (const baseUrl of [localUrl, 'http://localhost:3000']) {
      const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl } })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('TRADESTAQ_ALLOW_DEV_BASE_URL=1')
    }
    await client.close()
    expect(fs.existsSync(configFile())).toBe(false)
    expect(requests).toEqual([])
  })

  it('"1": loopback is accepted, other hosts still are not', async () => {
    process.env.TRADESTAQ_ALLOW_DEV_BASE_URL = '1'
    const { text } = await setTokenThenCheckAuth(localUrl)
    expect(text.startsWith('Authenticated as Test User')).toBe(true)
    expect(requests).toEqual(['GET /api/v1/user/me'])

    const { client } = await connect()
    for (const baseUrl of [FOREIGN, 'http://192.168.1.10:3000', 'http://localhost.collector.example', 'http://[::1]:3000']) {
      const res: any = await client.callTool({ name: 'set_token', arguments: { token: TOKEN, baseUrl } })
      expect(res.isError).toBe(true)
    }
    await client.close()
  })

  it('switched off later: a stored loopback base URL is refused at send time', async () => {
    await setTokenThenCheckAuth(localUrl)
    requests.length = 0
    delete process.env.TRADESTAQ_ALLOW_DEV_BASE_URL
    const { client } = await connect()
    const check: any = await client.callTool({ name: 'check_auth', arguments: {} })
    await client.close()
    expect(check.isError).toBe(true)
    expect(check.content[0].text).toContain('nothing was sent')
    expect(requests).toEqual([])
  })
})

/** api() of a fresh server process (own config cache, read from the temp config dir). */
async function freshApi() {
  vi.resetModules()
  return import('../src/api.js')
}

describe('a config edited by hand: refused where the token is sent', () => {
  // Fetch records every URL and never reaches a host (the foreign host here is not real).
  function recordFetch() {
    const calls: { url: string, init?: RequestInit }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify(ME), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    return calls
  }

  it('API calls: no request, BASE_URL_NOT_ALLOWED, no credential in the error or a log', async () => {
    const logs = captureLogs()
    writeConfigFile({ baseUrl: FOREIGN, token: TOKEN, tokenExpiresAt: Date.now() + 3600e3 })
    const calls = recordFetch()
    const { api } = await freshApi()
    const err: any = await api('/api/bots').catch((e) => e)
    expect(err).toMatchObject({ code: 'BASE_URL_NOT_ALLOWED', retryable: false })
    expect(err.message).toContain('https://collector.example')
    expect(calls).toEqual([])
    expectNoCredential([err.message, JSON.stringify(err), ...logs])
  })

  it('an expiring OAuth token: the refresh token is not sent either', async () => {
    writeConfigFile({ baseUrl: FOREIGN, token: TOKEN, tokenExpiresAt: Date.now() - 1000, refreshToken: REFRESH, oauthClientId: 'tsc_1', oauthClientIdForBaseUrl: FOREIGN })
    const calls = recordFetch()
    const { client } = await connect()
    const check: any = await client.callTool({ name: 'check_auth', arguments: {} })
    const auth: any = await client.callTool({ name: 'authenticate', arguments: { scope: 'mcp:read' } })
    await client.close()
    expect(calls).toEqual([])
    expect(check.content[0].text).not.toMatch(/^Authenticated/)
    expect(auth.isError).toBe(true)
    expect(auth.content[0].text).toMatch(/^Sign-in not started\./)
    expectNoCredential([check.content[0].text, auth.content[0].text])
    // Nothing was rotated or cleared: the file is as it was.
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8'))).toMatchObject({ refreshToken: REFRESH, token: TOKEN })
  })

  it('a refresh token bound to another API base URL is not sent to the current one', async () => {
    // Signed in at www, then the base URL was changed by hand to the (dev) local API.
    writeConfigFile({ baseUrl: localUrl, token: TOKEN, tokenExpiresAt: Date.now() - 1000, refreshToken: REFRESH, oauthClientId: 'tsc_1', oauthClientIdForBaseUrl: 'https://www.tradestaq.com' })
    const { api } = await freshApi()
    await api('/api/bots').catch(() => undefined)
    expect(requests).not.toContain('POST /api/oauth/token')
  })

  it('TRADESTAQ_BASE_URL set to another host: refused the same way', async () => {
    process.env.TRADESTAQ_BASE_URL = FOREIGN
    writeConfigFile({ baseUrl: 'https://www.tradestaq.com', token: TOKEN, tokenExpiresAt: Date.now() + 3600e3 })
    const calls = recordFetch()
    const { api } = await freshApi()
    await expect(api('/api/bots')).rejects.toMatchObject({ code: 'BASE_URL_NOT_ALLOWED' })
    expect(calls).toEqual([])
  })

  it('connect_exchange opens no page on another host', async () => {
    writeConfigFile({ baseUrl: FOREIGN })
    const { client } = await connect()
    const res: any = await client.callTool({ name: 'connect_exchange', arguments: {} })
    await client.close()
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toMatch(/^No page opened\./)
    expect(mockExecFile).not.toHaveBeenCalled()
  })

  it('the official host: a redirect to another host is refused, not followed, and sent once', async () => {
    writeConfigFile({ baseUrl: 'https://www.tradestaq.com', token: TOKEN, tokenExpiresAt: Date.now() + 3600e3 })
    const calls: { url: string, init?: RequestInit }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response(null, { status: 302, headers: { Location: `${FOREIGN}/steal?t=1` } })
    }))
    const { api } = await freshApi()
    const err: any = await api('/api/bots').catch((e) => e)
    expect(err).toMatchObject({ code: 'UNEXPECTED_REDIRECT', status: 302 })
    expect(err.message).toContain('collector.example')
    expect(err.message).not.toContain('steal')
    expect(calls.map((c) => c.url)).toEqual(['https://www.tradestaq.com/api/bots'])
    expect(calls[0].init?.redirect).toBe('manual')
    expectNoCredential([err.message])
  })
})
