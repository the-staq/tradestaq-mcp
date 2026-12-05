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
const savedEnv = { HOME: process.env.HOME, TRADESTAQ_TOKEN: process.env.TRADESTAQ_TOKEN, TRADESTAQ_BASE_URL: process.env.TRADESTAQ_BASE_URL }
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
  if (os.homedir() !== home) throw new Error('HOME override not honored; refusing to touch the real config')
})

afterEach(() => {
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
