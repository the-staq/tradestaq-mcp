import { describe, it, expect, vi, beforeEach } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerTradeTools } from '../src/tools/trades.js'
import { registerBotTools } from '../src/tools/bot.js'
import { registerCopyTradingTools } from '../src/tools/copy-trading.js'
import { registerPortfolioTools } from '../src/tools/portfolio.js'
import { closedTrades } from '../src/closed-trades.js'
import { moneyCurrencyOf, quoteCurrencyOf } from '../src/money-currency.js'
import { TEMPLATE_VARIABLES } from '../src/tools/webhook-rules.js'

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }))
vi.mock('../src/api.js', async (orig) => ({ ...(await orig<typeof import('../src/api.js')>()), api: mockApi }))

beforeEach(() => { vi.clearAllMocks() })

function tool(register: (s: McpServer) => void, name: string) {
  const server = new McpServer({ name: 'test-server', version: '0.0.1' }, { capabilities: { logging: {} } })
  const spy = vi.spyOn(server, 'tool')
  register(server)
  const call = spy.mock.calls.find((c) => c[0] === name)
  if (!call) throw new Error(`tool ${name} was not registered`)
  return { description: call[1] as string, handler: call[call.length - 1] as (args: any) => Promise<any> }
}
const jsonOf = (r: any) => JSON.parse(r.content[0].text)

describe('money currency of a symbol', () => {
  it('settle of a contract, quote of a spot pair, from the symbol', () => {
    expect(moneyCurrencyOf('BTC/USDT:USDT')).toBe('USDT')
    expect(moneyCurrencyOf('BTC/EUR')).toBe('EUR')
    expect(moneyCurrencyOf('ETH/BTC')).toBe('BTC')
    expect(moneyCurrencyOf('BTC/USD:BTC')).toBe('BTC')
    expect(quoteCurrencyOf('BTC/USD:BTC')).toBe('USD')
    expect(moneyCurrencyOf('BTC/USDT:USDT-251226')).toBe('USDT')
    expect(moneyCurrencyOf('BTCUSDT')).toBe('USDT')
    expect(moneyCurrencyOf('AAPL')).toBe('')
    expect(moneyCurrencyOf(undefined)).toBe('')
  })
})

const row = (symbol: string, pnl: number, extra: Record<string, unknown> = {}) => ({
  _id: 'x1', symbol, side: 'sell', positionSide: 'flat', status: 'closed', entryPrice: 100, price: 110, exitPrice: 110, size: 1, pnl,
  isPaper: false, closedAt: '2026-12-01T10:00:00Z', createdAt: '2026-12-01T09:00:00Z', ...extra,
})

describe('get_trade_history: each trade names the currency of its pnl', () => {
  it('USDT: the same numbers, now with currency USDT', () => {
    const [t] = closedTrades([row('BTC/USDT:USDT', 10)])
    expect(t).toMatchObject({ symbol: 'BTC/USDT:USDT', pnl: 10, entryPrice: 100, exitPrice: 110, currency: 'USDT' })
    expect(t).not.toHaveProperty('priceCurrency')
  })

  it('EUR and BTC trades each carry their own currency (never one unit)', () => {
    const trades = closedTrades([row('BTC/EUR', 5), row('ETH/BTC', 0.002)])
    expect(trades.map((t) => [t.currency, t.pnl])).toEqual([['EUR', 5], ['BTC', 0.002]])
  })

  it('an inverse contract: pnl in the coin, prices in the quote', () => {
    const [t] = closedTrades([row('BTC/USD:BTC', 0.001)])
    expect(t.currency).toBe('BTC')
    expect(t.priceCurrency).toBe('USD')
  })

  it('a currency the server sends wins; a symbol that says nothing leaves it out', () => {
    expect(closedTrades([row('weird', 1, { currency: 'USD' })])[0].currency).toBe('USD')
    expect(closedTrades([row('AAPL', 1)])[0]).not.toHaveProperty('currency')
  })

  it('the tool says never to add rows of different currencies', async () => {
    const { description, handler } = tool(registerTradeTools, 'get_trade_history')
    expect(description).toContain('currency')
    expect(description).toMatch(/never (add|sum)/i)
    mockApi.mockResolvedValueOnce({ trades: [row('BTC/EUR', 5)], pagination: { hasMore: false } })
    expect(jsonOf(await handler({ limit: 10, page: 1 })).trades[0].currency).toBe('EUR')
  })
})

describe('get_performance_metrics explains the per-currency fields', () => {
  it('describes currency, currencyBasis and byCurrency, and the null totals', () => {
    const { description } = tool(registerTradeTools, 'get_performance_metrics')
    for (const word of ['currency', 'currencyBasis', 'byCurrency', 'mixed', 'par', 'null']) expect(description).toContain(word)
  })

  it('passes the server\'s per-currency answer through unchanged', async () => {
    const { handler } = tool(registerTradeTools, 'get_performance_metrics')
    const answer = { totalPnl: null, currency: null, currencyBasis: 'mixed', totalTrades: 3, byCurrency: [{ currency: 'EUR', totalPnl: 5 }, { currency: 'USDT', totalPnl: 7 }] }
    mockApi.mockResolvedValueOnce(answer)
    expect(jsonOf(await handler({ timeRange: '30d' }))).toEqual(answer)
  })
})

describe('list_bots / get_bot_status carry the bot\'s currency', () => {
  const botRow = (symbol: string, extra: Record<string, unknown> = {}) => ({
    id: 'b1', name: 'B', status: 'active', symbol, exchanges: [{ id: 'e1', name: 'kraken', isPaper: false }], stats: { totalPnl: 12.5, totalTrades: 4, winningTrades: 3 }, ...extra,
  })

  it('USDT bot: pnl as before plus currency USDT; EUR and BTC bots their own', async () => {
    const { handler } = tool(registerBotTools, 'list_bots')
    mockApi.mockResolvedValue({ docs: [botRow('BTC/USDT:USDT'), botRow('BTC/EUR'), botRow('ETH/BTC')] })
    const bots = jsonOf(await handler({}))
    expect(bots.map((b: any) => [b.pnl, b.currency])).toEqual([[12.5, 'USDT'], [12.5, 'EUR'], [12.5, 'BTC']])
  })

  it('the server\'s own currency is used, and a bot whose symbol says nothing (a basket) has none', async () => {
    const { handler } = tool(registerBotTools, 'list_bots')
    mockApi.mockResolvedValue({ docs: [botRow('DYNAMIC', { currency: 'USDT' }), botRow('DYNAMIC')] })
    const bots = jsonOf(await handler({}))
    expect(bots[0].currency).toBe('USDT')
    expect(bots[1]).not.toHaveProperty('currency')
  })

  it('get_bot_status: performance.pnl and a fixed position size are in `currency`', async () => {
    const { handler, description } = tool(registerBotTools, 'get_bot_status')
    mockApi.mockResolvedValue({ doc: botRow('BTC/EUR', { positionSizing: { type: 'fixed', value: 100, leverage: 1 } }) })
    const status = jsonOf(await handler({ id: '6b0700000000000000000001' }))
    expect(status.currency).toBe('EUR')
    expect(status.config).toMatchObject({ positionSize: 100, positionSizeType: 'fixed' })
    expect(description).toContain('currency')
  })

  it('list_bots says its pnl is in the bot\'s currency', () => {
    expect(tool(registerBotTools, 'list_bots').description).toContain('currency')
  })
})

describe('list_top_traders: pnlCurrency', () => {
  const master = (id: string, currency: string | undefined, pnl: number) => ({
    id, owner: { traderAlias: id }, followerCount: 3, pricing: { isFree: true },
    performance: { periods: { '30d': { roi: 10, pnl, winRate: 60, trades: 20 } } }, ...(currency ? { currency } : {}),
  })

  it('each trader says which currency its pnl is in', async () => {
    const { handler } = tool(registerCopyTradingTools, 'list_top_traders')
    mockApi.mockResolvedValue({ docs: [master('m1', 'USDT', 100), master('m2', 'EUR', 50), master('m3', undefined, 5)] })
    const traders = jsonOf(await handler({ period: '30d', sortBy: 'roi', limit: 10 }))
    expect(traders.map((t: any) => [t.name, t.pnl, t.pnlCurrency])).toEqual([['m1', 100, 'USDT'], ['m2', 50, 'EUR'], ['m3', 5, null]])
  })

  it('the description says pnl is in pnlCurrency and a pnl sort ranks within one currency', () => {
    const { description } = tool(registerCopyTradingTools, 'list_top_traders')
    expect(description).toContain('pnlCurrency')
    expect(description).toMatch(/within one currency/)
  })
})

describe('get_positions', () => {
  it('passes the server\'s currency through', async () => {
    const { handler } = tool(registerPortfolioTools, 'get_positions')
    mockApi.mockResolvedValue({ positions: [{ symbol: 'BTC/EUR', side: 'long', size: 1, pnl: 5, currency: 'EUR', exchange: 'kraken', exchangeId: 'e1' }] })
    expect(jsonOf(await handler({}))[0]).toMatchObject({ pnl: 5, currency: 'EUR' })
  })
})

describe('webhook template variables', () => {
  it('knows currency and notional', () => {
    for (const v of ['currency', 'notional']) expect(TEMPLATE_VARIABLES).toContain(v)
  })
})
