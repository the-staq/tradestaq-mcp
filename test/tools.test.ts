import { describe, it, expect, vi, beforeEach } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerAuthTools } from '../src/tools/auth.js'
import { registerMarketTools } from '../src/tools/market.js'
import { registerPortfolioTools } from '../src/tools/portfolio.js'
import { registerStrategyTools } from '../src/tools/strategy.js'
import { registerBacktestTools } from '../src/tools/backtest.js'
import { registerBotTools } from '../src/tools/bot.js'
import { registerTradeTools } from '../src/tools/trades.js'
import { registerCopyTradingTools } from '../src/tools/copy-trading.js'
import { registerAdvisorTools } from '../src/tools/advisor.js'
import { registerStrategyLabTools } from '../src/tools/strategy-lab.js'
import { registerShareTools } from '../src/tools/share.js'
import { registerWebhookTools } from '../src/tools/webhooks.js'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

beforeEach(() => {
  vi.clearAllMocks()
})

function createServer() {
  return new McpServer(
    { name: 'test-server', version: '0.0.1' },
    { capabilities: { logging: {} } },
  )
}

describe('tool registration', () => {
  it('registerAuthTools registers without error', () => {
    const server = createServer()
    expect(() => registerAuthTools(server)).not.toThrow()
  })

  it('registerMarketTools registers without error', () => {
    const server = createServer()
    expect(() => registerMarketTools(server)).not.toThrow()
  })

  it('registerPortfolioTools registers without error', () => {
    const server = createServer()
    expect(() => registerPortfolioTools(server)).not.toThrow()
  })

  it('registerStrategyTools registers without error', () => {
    const server = createServer()
    expect(() => registerStrategyTools(server)).not.toThrow()
  })

  it('registerBacktestTools registers without error', () => {
    const server = createServer()
    expect(() => registerBacktestTools(server)).not.toThrow()
  })

  it('registerBotTools registers without error', () => {
    const server = createServer()
    expect(() => registerBotTools(server)).not.toThrow()
  })

  it('registerTradeTools registers without error', () => {
    const server = createServer()
    expect(() => registerTradeTools(server)).not.toThrow()
  })

  it('registerCopyTradingTools registers without error', () => {
    const server = createServer()
    expect(() => registerCopyTradingTools(server)).not.toThrow()
  })

  it('registerAdvisorTools registers without error', () => {
    const server = createServer()
    expect(() => registerAdvisorTools(server)).not.toThrow()
  })
})

// Every tool the server registers, the way src/index.ts builds it. The README and the
// package.json description state this count.
describe('the full tool set', () => {
  function registeredToolNames(transport: 'http' | 'stdio'): string[] {
    const server = createServer()
    const spy = vi.spyOn(server, 'tool')
    registerAuthTools(server, transport)
    registerMarketTools(server)
    registerPortfolioTools(server)
    registerStrategyTools(server)
    registerStrategyLabTools(server)
    registerBacktestTools(server)
    registerBotTools(server)
    registerTradeTools(server)
    registerShareTools(server)
    registerWebhookTools(server)
    registerCopyTradingTools(server)
    registerAdvisorTools(server)
    const names = spy.mock.calls.map((c) => c[0] as string)
    spy.mockRestore()
    return names
  }

  it.each(['stdio', 'http'] as const)('%s: 55 tools, each registered once', (transport) => {
    const names = registeredToolNames(transport)
    expect(names).toHaveLength(55)
    expect(new Set(names).size).toBe(55)
  })

  it('has no login tool: the ways in are authenticate and set_token', () => {
    const names = registeredToolNames('stdio')
    expect(names).not.toContain('login')
    expect(names).toEqual(expect.arrayContaining(['authenticate', 'set_token', 'check_auth', 'logout']))
  })

  it('the README and package.json state the same count', () => {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf-8')
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'))
    const count = registeredToolNames('stdio').length
    // Every count the text states ("55 tools", "55 AI-powered trading tools"), not just one of them.
    const stated = (text: string) => [...text.matchAll(/\b(\d+) (?:[A-Za-z-]+ ){0,3}tools\b/g)].map((m) => Number(m[1]))
    expect(stated(readme).length).toBeGreaterThan(0)
    expect(stated(readme).every((n) => n === count)).toBe(true)
    expect(stated(pkg.description)).toEqual([count])
    // One table row per tool, and no row for a tool that does not exist.
    const rows = [...readme.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1])
    expect(rows.sort()).toEqual(registeredToolNames('stdio').sort())
  })
})
