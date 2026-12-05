import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }))
vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js')
  return { ...actual, api: mockApi }
})

import { ApiError } from '../src/api.js'
import { INVALID_IDENTIFIER, isPathId, pathId, pathIdSchema } from '../src/path-id.js'
import { resolveStrategyName } from '../src/helpers.js'
import { registerBotTools } from '../src/tools/bot.js'
import { registerBacktestTools } from '../src/tools/backtest.js'
import { registerStrategyTools } from '../src/tools/strategy.js'
import { registerCopyTradingTools } from '../src/tools/copy-trading.js'
import { registerWebhookTools } from '../src/tools/webhooks.js'
import { registerShareTools } from '../src/tools/share.js'

beforeEach(() => {
  vi.resetAllMocks()
})

const BOT = '6b0700000000000000000001'
const DEST = 'd'.repeat(24)
const STRATEGY = '6a2000000000000000000001'
const MASTER = '6c0000000000000000000001'
const SHARE = '5a'.repeat(12)
const BACKTEST = '6b1000000000000000000007'

// Values that are not identifiers. Each must be refused before any request is made.
const MALFORMED = [
  '..', '.', '%2e%2e', '%2E%2E', 'a/b', 'a?b', 'a#b', 'a\\b', '', '   ', 'x'.repeat(5000),
  `../${BOT}`, `${BOT}/..`, `${BOT}/../x`, `${BOT}%2F..`, `${BOT}?x=1`, `${BOT}#x`, `${BOT}\\..`,
  `${BOT.slice(0, 22)}..`, `${BOT}\n..`, `a\u0000b`, 'a b', 'ａｂｃ',
]
// Malformed for an ID but a valid slug where a slug is accepted.
const MALFORMED_ID_ONLY = ['trade-wind', BOT.slice(0, 23), `${BOT}0`, 'g'.repeat(24)]

function errorOf(result: any) {
  expect(result?.isError).toBe(true)
  return JSON.parse(result.content[0].text).error
}

function expectRefused(result: any, field: string) {
  const error = errorOf(result)
  expect(error.code).toBe('INVALID_ARGUMENTS')
  expect(error.retryable).toBe(false)
  expect(error.message.startsWith(`${INVALID_IDENTIFIER} for ${field}:`)).toBe(true)
  expect(error.message).not.toMatch(/[\r\n]/)
  expect(error.message.length).toBeLessThan(250)
  expect(mockApi).not.toHaveBeenCalled()
}

function toolsOf(register: (server: McpServer) => void) {
  const server = new McpServer({ name: 'test-server', version: '0.0.1' }, { capabilities: {} })
  const spy = vi.spyOn(server, 'tool')
  register(server)
  // Kept now: the mocks are reset before each test.
  const calls = [...spy.mock.calls]
  spy.mockRestore()
  return (name: string) => {
    const call = calls.find((c) => c[0] === name)
    if (!call) throw new Error(`tool ${name} was not registered`)
    return { shape: call[2] as unknown as Record<string, z.ZodType>, handler: call[call.length - 1] as unknown as (args: any) => Promise<any> }
  }
}

interface Case {
  tool: string
  field: string
  kind?: 'id' | 'idOrSlug'
  args: (value: string) => Record<string, unknown>
}

const PAPER_DEPLOY = { exchangeId: 'ex-paper-1', symbol: 'BTC/USDT', live: false, positionSizePercent: 10, leverage: 1, start: true }

const FAMILIES: Array<{ family: string, register: (server: McpServer) => void, cases: Case[] }> = [
  {
    family: 'bot tools',
    register: registerBotTools,
    cases: [
      { tool: 'get_bot_status', field: 'id', args: (v) => ({ id: v }) },
      { tool: 'get_bot_logs', field: 'botId', args: (v) => ({ botId: v, limit: 10, include: ['runs', 'spinLogs', 'live'] }) },
      { tool: 'update_bot', field: 'id', args: (v) => ({ id: v, name: 'New name' }) },
      { tool: 'update_bot', field: 'id', args: (v) => ({ id: v, stopAfterClose: true }) },
      { tool: 'update_bot', field: 'id', args: (v) => ({ id: v, webhooks: [{ name: 'a', url: 'https://example.com/h' }] }) },
      { tool: 'update_bot', field: 'strategyId', kind: 'idOrSlug', args: (v) => ({ id: BOT, strategyId: v }) },
      { tool: 'start_bot', field: 'id', args: (v) => ({ id: v }) },
      { tool: 'stop_bot', field: 'id', args: (v) => ({ id: v }) },
      { tool: 'delete_bot', field: 'id', args: (v) => ({ id: v }) },
      { tool: 'export_bot_trades', field: 'id', args: (v) => ({ id: v, format: 'summary' }) },
      { tool: 'deploy_bot', field: 'strategyId', kind: 'idOrSlug', args: (v) => ({ strategyId: v, ...PAPER_DEPLOY }) },
    ],
  },
  {
    family: 'backtest tools',
    register: registerBacktestTools,
    cases: [
      { tool: 'get_backtest_results', field: 'jobId', args: (v) => ({ jobId: v }) },
      { tool: 'export_backtest', field: 'id', args: (v) => ({ id: v }) },
      { tool: 'what_if_backtest', field: 'strategyId', args: (v) => ({ strategyId: v, symbol: 'BTC/USDT', exchange: 'ex1', timeframe: '1h', period: '3m', initialBalance: 10000 }) },
    ],
  },
  {
    family: 'strategy tools',
    register: registerStrategyTools,
    cases: [
      { tool: 'get_strategy', field: 'id', kind: 'idOrSlug', args: (v) => ({ id: v }) },
      { tool: 'explain_strategy', field: 'id', kind: 'idOrSlug', args: (v) => ({ id: v }) },
      { tool: 'compare_strategies', field: 'ids', kind: 'idOrSlug', args: (v) => ({ ids: [STRATEGY, v] }) },
      { tool: 'compare_strategies', field: 'ids', kind: 'idOrSlug', args: (v) => ({ ids: [v, STRATEGY] }) },
      { tool: 'update_strategy', field: 'id', args: (v) => ({ id: v, name: 'New name' }) },
      { tool: 'list_strategy_versions', field: 'id', args: (v) => ({ id: v }) },
      { tool: 'validate_strategy_version', field: 'id', args: (v) => ({ id: v, exchangeId: 'ex1', symbol: 'ETH/USDT:USDT' }) },
      { tool: 'promote_strategy_version', field: 'id', args: (v) => ({ id: v, versionId: 'v2', channel: 'beta' }) },
    ],
  },
  {
    family: 'copy trading tools',
    register: registerCopyTradingTools,
    cases: [
      { tool: 'follow_trader', field: 'masterId', args: (v) => ({ masterId: v, exchangeId: 'ex1', multiplier: 1 }) },
    ],
  },
  {
    family: 'webhook tools',
    register: registerWebhookTools,
    cases: [
      { tool: 'list_bot_webhooks', field: 'botId', args: (v) => ({ botId: v }) },
      { tool: 'add_bot_webhook', field: 'botId', args: (v) => ({ botId: v, name: 'a', url: 'https://example.com/h' }) },
      { tool: 'update_bot_webhook', field: 'botId', args: (v) => ({ botId: v, destinationId: DEST, enabled: true }) },
      { tool: 'update_bot_webhook', field: 'destinationId', args: (v) => ({ botId: BOT, destinationId: v, enabled: true }) },
      { tool: 'delete_bot_webhook', field: 'botId', args: (v) => ({ botId: v, destinationId: DEST }) },
      { tool: 'delete_bot_webhook', field: 'destinationId', args: (v) => ({ botId: BOT, destinationId: v }) },
      { tool: 'preview_bot_webhook', field: 'botId', args: (v) => ({ botId: v, bodyTemplate: '{}' }) },
      { tool: 'preview_bot_webhook', field: 'destinationId', args: (v) => ({ botId: BOT, destinationId: v }) },
      { tool: 'test_bot_webhook', field: 'botId', args: (v) => ({ botId: v, destinationId: DEST, confirm: true }) },
      { tool: 'test_bot_webhook', field: 'destinationId', args: (v) => ({ botId: BOT, destinationId: v, confirm: true }) },
      { tool: 'get_bot_webhook_deliveries', field: 'botId', args: (v) => ({ botId: v, destinationId: DEST }) },
      { tool: 'get_bot_webhook_deliveries', field: 'destinationId', args: (v) => ({ botId: BOT, destinationId: v }) },
    ],
  },
  {
    family: 'share tools',
    register: registerShareTools,
    cases: [
      { tool: 'list_bot_share_links', field: 'botId', args: (v) => ({ botId: v }) },
      { tool: 'create_bot_share_link', field: 'botId', args: (v) => ({ botId: v, expiresIn: '7d', showPositions: true, showTrades: true, showPnL: false, showBalance: false }) },
      { tool: 'revoke_bot_share_link', field: 'botId', args: (v) => ({ botId: v, shareId: SHARE }) },
      { tool: 'revoke_bot_share_link', field: 'shareId', args: (v) => ({ botId: BOT, shareId: v }) },
    ],
  },
]

describe('pathId', () => {
  it('returns a valid ID unchanged, in either case, trimmed', () => {
    expect(pathId(BOT)).toBe(BOT)
    expect(pathId(BOT.toUpperCase())).toBe(BOT.toUpperCase())
    expect(pathId(`  ${BOT}\n`)).toBe(BOT)
    expect(pathId('trade-wind', 'idOrSlug')).toBe('trade-wind')
    expect(pathId('My_Strategy-2', 'idOrSlug')).toBe('My_Strategy-2')
    expect(pathId(BOT, 'idOrSlug')).toBe(BOT)
  })

  it('rejects malformed identifiers', () => {
    for (const kind of ['id', 'idOrSlug'] as const) {
      for (const value of MALFORMED) {
        expect(isPathId(value, kind), JSON.stringify(value)).toBe(false)
        expect(() => pathId(value, kind), JSON.stringify(value)).toThrow(ApiError)
      }
    }
    for (const value of MALFORMED_ID_ONLY) expect(() => pathId(value), value).toThrow(ApiError)
    expect(() => pathId('x'.repeat(101), 'idOrSlug')).toThrow(ApiError)
    for (const value of [undefined, null, 42, {}, ['a']]) expect(() => pathId(value)).toThrow(ApiError)
  })

  it('refuses with a short, one-line message that names the argument', () => {
    let err: unknown
    try { pathId(`${'y'.repeat(100)}\n\u0007/..`, 'id', 'botId') } catch (e) { err = e }
    expect(err).toBeInstanceOf(ApiError)
    const e = err as ApiError
    expect(e.status).toBe(400)
    expect(e.code).toBe('INVALID_ARGUMENTS')
    expect(e.retryable).toBe(false)
    expect(e.message).toBe(`${INVALID_IDENTIFIER} for botId: expected a 24-character hexadecimal ID (got "${'y'.repeat(60)}…").`)
    expect(() => pathId('')).toThrow(/got an empty value/)
    expect(() => pathId(undefined)).toThrow(/none given/)
  })

  it('pathIdSchema rejects malformed identifiers without echoing them', () => {
    const marker = '../../not-an-id-marker'
    const result = pathIdSchema().safeParse(marker)
    expect(result.success).toBe(false)
    expect(result.error!.issues.map((i) => i.message)).toEqual([INVALID_IDENTIFIER])
    expect(JSON.stringify(result.error!.issues)).not.toContain('not-an-id-marker')
    for (const value of MALFORMED) {
      expect(pathIdSchema().safeParse(value).success, JSON.stringify(value)).toBe(false)
      expect(pathIdSchema('idOrSlug').safeParse(value).success, JSON.stringify(value)).toBe(false)
    }
    expect(pathIdSchema().parse(` ${BOT} `)).toBe(BOT)
    expect(pathIdSchema('idOrSlug').parse('trade-wind')).toBe('trade-wind')
  })
})

describe.each(FAMILIES)('$family', ({ register, cases }) => {
  const tool = toolsOf(register)

  it.each(cases)('$tool rejects malformed identifiers in $field before any request', async ({ tool: name, field, kind, args }) => {
    const { handler } = tool(name)
    const values = kind === 'idOrSlug' ? MALFORMED : [...MALFORMED, ...MALFORMED_ID_ONLY]
    for (const value of values) {
      mockApi.mockClear()
      expectRefused(await handler(args(value)), field)
    }
  })

  it.each(cases)('$tool input schema rejects malformed identifiers in $field', ({ tool: name, field, kind }) => {
    const { shape } = tool(name)
    const schema = field === 'ids' ? (shape.ids as any).element as z.ZodType : shape[field]
    expect(schema, field).toBeDefined()
    const values = kind === 'idOrSlug' ? MALFORMED : [...MALFORMED, ...MALFORMED_ID_ONLY]
    for (const value of values) expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(false)
    expect(schema.safeParse(BOT).success).toBe(true)
    if (kind === 'idOrSlug') expect(schema.safeParse('trade-wind').success).toBe(true)
  })
})

describe('valid identifiers build the same paths as before', () => {
  it('bot tools', async () => {
    const tool = toolsOf(registerBotTools)
    mockApi.mockResolvedValue({ doc: { id: BOT, name: 'B', status: 'active' } })
    await tool('get_bot_status').handler({ id: BOT })
    await tool('get_bot_status').handler({ id: BOT.toUpperCase() })
    await tool('start_bot').handler({ id: BOT })
    await tool('stop_bot').handler({ id: ` ${BOT} ` })
    expect(mockApi.mock.calls.map((c) => c[0])).toEqual([
      `/api/bots/${BOT}`,
      `/api/bots/${BOT.toUpperCase()}`,
      `/api/bots/${BOT}/status`,
      `/api/bots/${BOT}/status`,
    ])
  })

  it('backtest tools', async () => {
    const tool = toolsOf(registerBacktestTools)
    mockApi.mockResolvedValue({ status: 'completed', metrics: {} })
    await tool('get_backtest_results').handler({ jobId: BACKTEST })
    const out = JSON.parse((await tool('export_backtest').handler({ id: BACKTEST })).content[0].text)
    expect(mockApi.mock.calls.map((c) => c[0])).toEqual([`/api/backtests/${BACKTEST}`, `/api/backtests/${BACKTEST}`])
    expect(out.exportLinks).toEqual({ csv: `/api/backtests/${BACKTEST}/export/csv`, pdf: `/api/backtests/${BACKTEST}/export/pdf` })
  })

  it('strategy tools', async () => {
    const tool = toolsOf(registerStrategyTools)
    mockApi.mockResolvedValue({ doc: { id: STRATEGY, name: 'S' }, data: { id: STRATEGY, name: 'S' } })
    await tool('explain_strategy').handler({ id: 'trade-wind' })
    await tool('get_strategy').handler({ id: 'trade-wind' })
    await tool('get_strategy').handler({ id: STRATEGY })
    await tool('promote_strategy_version').handler({ id: STRATEGY, versionId: 'v2', channel: 'beta' })
    expect(mockApi.mock.calls.map((c) => c[0])).toEqual([
      '/api/tradedroid/strategies/trade-wind',
      // A slug goes to the route that resolves slugs; an ID reads the owner route first.
      '/api/tradedroid/strategies/trade-wind',
      `/api/user-strategies/${STRATEGY}`,
      `/api/tradedroid/strategies/${STRATEGY}/versions/promote`,
    ])
  })

  it('resolveStrategyName returns a malformed value as it is, with no request', async () => {
    expect(await resolveStrategyName('../x')).toBe('../x')
    expect(mockApi).not.toHaveBeenCalled()
  })

  it('copy trading tools', async () => {
    mockApi.mockResolvedValue({ id: 'sub-1' })
    await toolsOf(registerCopyTradingTools)('follow_trader').handler({ masterId: MASTER, exchangeId: 'ex1', multiplier: 1 })
    expect(mockApi).toHaveBeenCalledWith(`/api/masters/${MASTER}/subscribe`, { method: 'POST', body: { exchangeId: 'ex1', multiplier: 1 } })
  })

  it('webhook tools', async () => {
    const tool = toolsOf(registerWebhookTools)
    mockApi.mockResolvedValue({ deliveries: [], destinations: [] })
    await tool('list_bot_webhooks').handler({ botId: BOT })
    await tool('delete_bot_webhook').handler({ botId: BOT, destinationId: DEST })
    await tool('get_bot_webhook_deliveries').handler({ botId: BOT, destinationId: DEST })
    expect(mockApi.mock.calls.map((c) => c[0])).toEqual([
      `/api/bots/${BOT}/webhooks`,
      `/api/bots/${BOT}/webhooks/${DEST}`,
      `/api/bots/${BOT}/webhooks/${DEST}/deliveries`,
    ])
  })

  it('share tools', async () => {
    mockApi.mockResolvedValue({ success: true })
    await toolsOf(registerShareTools)('revoke_bot_share_link').handler({ botId: BOT, shareId: SHARE })
    expect(mockApi).toHaveBeenCalledWith(`/api/bots/${BOT}/share?shareId=${SHARE}`, { method: 'DELETE' })
  })
})

// --- every identifier in an API path goes through pathId ------------------------------------

// Path values that are not tool arguments: the server's own IDs from its reply, and the
// result of resolveExchangeId (an ID it checked, or one the server listed). Exact counts.
const NOT_TOOL_ARGUMENTS = [
  { file: 'src/tools/bot.ts', expr: 'botId', count: 2 },
  { file: 'src/tools/backtest.ts', expr: 'jobId', count: 1 },
  { file: 'src/tools/market.ts', expr: 'encodeURIComponent(exchangeId)', count: 1 },
]

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return path.endsWith('.ts') ? [path] : []
  })
}

/** The interpolations in the path part of every `/api/...` template literal, and any `'/api/...' +` concatenation. */
function apiPathInterpolations(file: string) {
  const code = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const found: Array<{ expr: string, line: number }> = []
  const concatenations: number[] = []
  const visit = (node: ts.Node) => {
    if (ts.isTemplateExpression(node)) {
      const quasis = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)]
      const start = quasis.findIndex((q) => q.includes('/api/'))
      if (start !== -1) {
        let text = quasis[start].slice(quasis[start].indexOf('/api/'))
        // The path ends at a query, a fragment, or text that cannot be in a path (a message around it).
        for (let i = start; i < node.templateSpans.length && !/[?#\s"'`()<>]/.test(text); i++) {
          const expr = node.templateSpans[i].expression.getText(sf)
          found.push({ expr, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
          text += quasis[i + 1]
        }
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      && [node.left, node.right].some((side) => ts.isStringLiteralLike(side) && side.text.includes('/api/'))) {
      concatenations.push(sf.getLineAndCharacterOfPosition(node.getStart()).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { found, concatenations }
}

describe('API paths', () => {
  it('every identifier in an API path goes through pathId', () => {
    const raw: Record<string, number> = {}
    const offenders: string[] = []
    let checked = 0
    for (const file of sourceFiles(join(ROOT, 'src'))) {
      const rel = relative(ROOT, file).split('\\').join('/')
      const { found, concatenations } = apiPathInterpolations(file)
      for (const line of concatenations) offenders.push(`${rel}:${line} builds an API path by concatenation`)
      for (const { expr, line } of found) {
        checked++
        if (/^pathId\(/.test(expr)) continue
        const key = `${rel} ${expr}`
        raw[key] = (raw[key] ?? 0) + 1
        if (!NOT_TOOL_ARGUMENTS.some((a) => a.file === rel && a.expr === expr)) offenders.push(`${rel}:${line} \${${expr}}`)
      }
    }
    expect(offenders).toEqual([])
    expect(raw).toEqual(Object.fromEntries(NOT_TOOL_ARGUMENTS.map((a) => [`${a.file} ${a.expr}`, a.count])))
    // The scan sees the paths (a broken scan would pass vacuously).
    expect(checked).toBeGreaterThan(30)
  })
})
