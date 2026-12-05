import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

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
    expect(() => pathId('x'.repeat(201), 'idOrSlug')).toThrow(ApiError)
    for (const value of [undefined, null, 42, {}, ['a']]) expect(() => pathId(value)).toThrow(ApiError)
  })

  it('refuses a valid identifier wrapped in an array', () => {
    // An array whose only element is a valid ID reads as that ID once turned into text.
    expect(isPathId([BOT])).toBe(false)
    expect(isPathId(['trade-wind'], 'idOrSlug')).toBe(false)
    expect(() => pathId([BOT])).toThrow(ApiError)
    expect(() => pathId([BOT], 'idOrSlug')).toThrow(ApiError)
    expect(() => pathId(['trade-wind'], 'idOrSlug')).toThrow(ApiError)
    expect(pathIdSchema().safeParse([BOT]).success).toBe(false)
  })

  it('accepts slugs up to 200 characters', () => {
    // A community strategy's slug: its name (up to 100 characters), a base-36 timestamp, and for a
    // copy "-copy-" and a millisecond timestamp.
    const community = `${'a'.repeat(100)}-${Date.UTC(2026, 11, 5).toString(36)}`
    const copy = `${community}-copy-${Date.UTC(2026, 11, 5)}`
    const copyOfCopy = `${copy}-copy-${Date.UTC(2026, 11, 6)}`
    for (const slug of [community, copy, copyOfCopy, 'x'.repeat(200)]) {
      expect(slug.length, slug).toBeLessThanOrEqual(200)
      expect(pathId(slug, 'idOrSlug')).toBe(slug)
      expect(isPathId(slug, 'idOrSlug')).toBe(true)
      expect(pathIdSchema('idOrSlug').parse(slug)).toBe(slug)
    }
    expect(copy.length).toBeGreaterThan(100)
    expect(isPathId('x'.repeat(201), 'idOrSlug')).toBe(false)
    expect(pathIdSchema('idOrSlug').safeParse('x'.repeat(201)).success).toBe(false)
    // An ID is still exactly 24 characters.
    expect(isPathId('a'.repeat(25))).toBe(false)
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

  it('pathIdSchema rejects malformed identifiers with the expected shape, without echoing them', () => {
    const marker = '../../not-an-id-marker'
    const result = pathIdSchema().safeParse(marker)
    expect(result.success).toBe(false)
    expect(result.error!.issues.map((i) => i.message)).toEqual([`${INVALID_IDENTIFIER}: expected a 24-character hexadecimal ID`])
    expect(JSON.stringify(result.error!.issues)).not.toContain('not-an-id-marker')
    const slugResult = pathIdSchema('idOrSlug').safeParse(`${marker}?`)
    expect(slugResult.error!.issues.map((i) => i.message)).toEqual([`${INVALID_IDENTIFIER}: expected an ID or a slug (letters, digits, "-" and "_", up to 200 characters)`])
    expect(JSON.stringify(slugResult.error!.issues)).not.toContain('not-an-id-marker')
    for (const value of MALFORMED) {
      expect(pathIdSchema().safeParse(value).success, JSON.stringify(value)).toBe(false)
      expect(pathIdSchema('idOrSlug').safeParse(value).success, JSON.stringify(value)).toBe(false)
    }
    expect(pathIdSchema().parse(` ${BOT} `)).toBe(BOT)
    expect(pathIdSchema('idOrSlug').parse('trade-wind')).toBe('trade-wind')
  })
})

describe('what an MCP client sees for a refused identifier', () => {
  async function connected() {
    const server = new McpServer({ name: 'test-server', version: '0.0.1' }, { capabilities: {} })
    registerBotTools(server)
    registerStrategyTools(server)
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'test-client', version: '0.0.1' })
    await client.connect(clientSide)
    return client
  }

  it.each([
    { name: 'get_bot_status', args: { id: 'trade-wind-marker' }, expected: `${INVALID_IDENTIFIER}: expected a 24-character hexadecimal ID at id` },
    { name: 'get_bot_logs', args: { botId: '../marker', include: ['runs'] }, expected: `${INVALID_IDENTIFIER}: expected a 24-character hexadecimal ID at botId` },
    { name: 'get_strategy', args: { id: '../x/marker' }, expected: `${INVALID_IDENTIFIER}: expected an ID or a slug (letters, digits, "-" and "_", up to 200 characters) at id` },
    { name: 'compare_strategies', args: { ids: [STRATEGY, 'bad/marker'] }, expected: `${INVALID_IDENTIFIER}: expected an ID or a slug (letters, digits, "-" and "_", up to 200 characters) at ids[1]` },
  ])('$name names the argument and the expected shape, not the value', async ({ name, args, expected }) => {
    const client = await connected()
    const result: any = await client.callTool({ name, arguments: args })
    expect(result.isError).toBe(true)
    const text: string = result.content[0].text
    expect(text).toContain(expected)
    expect(text).not.toContain('marker')
    expect(mockApi).not.toHaveBeenCalled()
    await client.close()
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

// Path values that are not tool arguments: the server's own ID for the backtest it just queued,
// polled by what_if_backtest. Exact counts. (api() checks that path too, like every other.)
const NOT_TOOL_ARGUMENTS = [
  { file: 'src/tools/backtest.ts', expr: 'jobId', count: 1 },
]

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return path.endsWith('.ts') ? [path] : []
  })
}

// Text that starts an API path ("/api/..." or a bare "/api" that is continued elsewhere).
const API_TEXT = /\/api(?:\/|$)/
// The path part of a template ends at a query, a fragment, or text that cannot be in a path.
const PATH_END = /[?#\s"'`()<>]/

/** String constants (`const X = '...'`, and string properties of `const X = { y: '...' }`), by name. */
type Constants = Map<string, string>

function stringOf(node: ts.Node | undefined): string | undefined {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined
}

function collectConstants(sf: ts.SourceFile, withVariables = false): Constants {
  const out: Constants = new Map()
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclarationList(node) && (withVariables || node.flags & ts.NodeFlags.Const)) {
      for (const d of node.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue
        const text = stringOf(d.initializer)
        if (text !== undefined) out.set(d.name.text, text)
        if (ts.isObjectLiteralExpression(d.initializer)) {
          for (const prop of d.initializer.properties) {
            const value = ts.isPropertyAssignment(prop) ? stringOf(prop.initializer) : undefined
            if (value !== undefined && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) out.set(`${d.name.text}.${prop.name.text}`, value)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

function isPathIdCall(node: ts.Expression): boolean {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'pathId'
}

/**
 * Every API path a source file builds: the interpolations in the path part of each template
 * (constants it names count as text, so `${BOTS}/${id}` is seen), and the constructions that
 * cannot be checked that way (`+`, `.concat`, an array joined into a path), which are refused.
 */
function scanApiPaths(code: string, file: string, shared: Constants = new Map()) {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const local = collectConstants(sf)
  // `let` and `var` too, for the start value of a path appended to with +=.
  const variables = collectConstants(sf, true)
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart()).line + 1
  // The text a node stands for, when it is known without running the code.
  const textOf = (node: ts.Expression): string | undefined => {
    const literal = stringOf(node)
    if (literal !== undefined) return literal
    if (ts.isParenthesizedExpression(node)) return textOf(node.expression)
    const name = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) ? node.getText(sf) : undefined
    if (name !== undefined) return local.get(name) ?? shared.get(name)
    if (ts.isConditionalExpression(node)) {
      return [textOf(node.whenTrue), textOf(node.whenFalse)].find((t) => t !== undefined && API_TEXT.test(t))
    }
    if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('')
    return undefined
  }
  const isApiText = (node: ts.Expression) => {
    const text = textOf(node)
    return text !== undefined && API_TEXT.test(text)
  }

  const found: Array<{ expr: string, line: number, checked: boolean }> = []
  const refused: Array<{ what: string, line: number }> = []
  const visit = (node: ts.Node) => {
    if (ts.isTemplateExpression(node)) {
      // Head, then each interpolation and the text after it; a known constant counts as text.
      const parts: Array<{ text: string } | { expr: ts.Expression }> = [{ text: node.head.text }]
      for (const span of node.templateSpans) {
        const text = textOf(span.expression)
        parts.push(text !== undefined ? { text } : { expr: span.expression }, { text: span.literal.text })
      }
      let path: string | undefined
      let before = ''
      for (const part of parts) {
        if ('text' in part) {
          if (path === undefined) {
            before += part.text
            const at = before.indexOf('/api/')
            if (at !== -1) path = before.slice(at)
          } else {
            path += part.text
          }
          if (path !== undefined && PATH_END.test(path)) break
        } else if (path !== undefined) {
          found.push({ expr: part.expr.getText(sf), line: lineOf(node), checked: isPathIdCall(part.expr) })
        } else {
          // An unknown value before "/api/" (e.g. a base URL): the path starts after it.
          before = ''
        }
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && [node.left, node.right].some(isApiText)) {
      refused.push({ what: 'builds an API path by concatenation', line: lineOf(node) })
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
      && (isApiText(node.right) || (ts.isIdentifier(node.left) && API_TEXT.test(variables.get(node.left.text) ?? '')))) {
      refused.push({ what: 'appends to an API path', line: lineOf(node) })
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'concat' && isApiText(node.expression.expression)) {
      refused.push({ what: 'builds an API path with concat()', line: lineOf(node) })
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.some((e) => isApiText(e))
      && node.elements.some((e) => stringOf(e) === undefined && !isPathIdCall(e) && !isApiText(e))) {
      refused.push({ what: 'builds an API path from an array', line: lineOf(node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { found, refused }
}

/** The constants of every source file, for names one file imports from another. A name with two values is left out. */
function sharedConstants(files: string[]): Constants {
  const seen = new Map<string, Set<string>>()
  for (const file of files) {
    for (const [name, value] of collectConstants(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true))) {
      seen.set(name, (seen.get(name) ?? new Set()).add(value))
    }
  }
  return new Map([...seen].filter(([, values]) => values.size === 1).map(([name, values]) => [name, [...values][0]]))
}

/** What the scan reports for one snippet: identifiers not checked by pathId, and refused constructions. */
function offendersIn(code: string) {
  const { found, refused } = scanApiPaths(code, 'snippet.ts')
  return [...found.filter((f) => !f.checked).map((f) => f.expr), ...refused.map((r) => r.what)]
}

describe('API path scan', () => {
  it.each([
    ['a raw interpolation', 'api(`/api/bots/${id}`)'],
    ['a base-path constant', "const BOTS = '/api/bots'\napi(`${BOTS}/${id}`)"],
    ['a base-path constant in a template literal', 'const BOTS = `/api/bots/`\napi(`${BOTS}${id}/status`)'],
    ['a constant holding "/api" alone', "const API = '/api'\napi(`${API}/bots/${id}`)"],
    ['a constant property', "const PATHS = { bots: '/api/bots' }\napi(`${PATHS.bots}/${id}`)"],
    ['a conditional base path', "api(`${live ? '/api/bots' : '/api/paper-bots'}/${id}`)"],
    ['concatenation', "api('/api/bots/' + id)"],
    ['concatenation onto a constant', "const BOTS = '/api/bots/'\napi(BOTS + id)"],
    ['a split string', "api('/api' + `/bots/${id}`)"],
    ['appending with +=', "let p = '/api/bots/'\np += id\napi(p)"],
    ['an array joined into a path', "api(['/api/bots', id].join('/'))"],
    ['an array of a constant and a value', "const BOTS = '/api/bots'\nconst parts = [BOTS, id]\napi(parts.join('/'))"],
    ['concat()', "api('/api/bots/'.concat(id))"],
    ['concat() on a constant', "const BOTS = '/api/bots/'\napi(BOTS.concat(id))"],
    ['a pathId result concatenated with the raw value', 'api(`/api/bots/${pathId(id) + id}`)'],
    ['a pathId result followed by the raw value', 'api(`/api/bots/${pathId(id)}${id}`)'],
    ['concat() on a pathId result', 'api(`/api/bots/${pathId(id).concat(id)}`)'],
    ['a value passed through another function', 'api(`/api/bots/${String(id)}`)'],
  ])('reports %s', (_name, code) => {
    expect(offendersIn(code)).not.toEqual([])
  })

  it.each([
    ['a checked identifier', 'api(`/api/bots/${pathId(id)}`)'],
    ['a checked identifier with a field name and a query', "api(`/api/bots/${pathId(botId, 'id', 'botId')}/runs?${params}&limit=${n}`)"],
    ['a checked identifier after a constant', "const BOTS = '/api/bots'\napi(`${BOTS}/${pathId(id)}/status`)"],
    ['a fixed path', "api('/api/exchanges')"],
    ['a conditional base path with a query', "const endpoint = `${owned ? '/api/user-strategies' : '/api/tradedroid/strategies'}?${params}`"],
    ['a path built by a helper', 'api(`${dest(botId, destinationId)}/deliveries`)'],
    ['text that mentions a path', 'throw new Error(`see /api/bots (${reason})`)'],
    ['a base URL before the path', 'fetch(`${config.baseUrl}/api/oauth/token`)'],
    ['an array of fixed paths', "const ROUTES = ['/api/bots', '/api/exchanges']"],
  ])('does not report %s', (_name, code) => {
    expect(offendersIn(code)).toEqual([])
  })

  it('every identifier in an API path goes through pathId', () => {
    const files = sourceFiles(join(ROOT, 'src'))
    const shared = sharedConstants(files)
    const raw: Record<string, number> = {}
    const offenders: string[] = []
    let checked = 0
    for (const file of files) {
      const rel = relative(ROOT, file).split('\\').join('/')
      const { found, refused } = scanApiPaths(readFileSync(file, 'utf8'), file, shared)
      for (const { what, line } of refused) offenders.push(`${rel}:${line} ${what}`)
      for (const { expr, line, checked: ok } of found) {
        checked++
        if (ok) continue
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
