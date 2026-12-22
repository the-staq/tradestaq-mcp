import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { api, ApiError } from '../api.js'
import { jsonResult, withErrorHandling } from '../helpers.js'
import { OBJECT_ID, pathId } from '../path-id.js'
import { resolveExchangeId } from '../resolve-exchange.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

async function defaultExchangeId(): Promise<string> {
  try {
    const data = await api<any>('/api/exchanges')
    // GET /api/exchanges returns { docs, totalDocs } (Payload docs carry `id`).
    const exchanges = Array.isArray(data?.docs) ? data.docs : Array.isArray(data?.exchanges) ? data.exchanges : []
    const active = exchanges.find((e: any) => e?.status === 'active' && (e.id || e._id))
    if (active) return String(active.id || active._id)
  } catch (err) {
    // A refused sign-in is reported, not taken for "no exchanges": the candles route needs
    // the same sign-in, so falling back would only fail there.
    if (err instanceof ApiError && err.code === 'AUTH_EXPIRED') throw err
    // Otherwise candles are still available from the public feed; don't fail the call.
  }
  return 'binance'
}

export function registerMarketTools(server: McpServer) {

  server.tool('get_price', 'Get the current price of a trading pair, along with its 24h change and volume, from a connected exchange. Use it for a quick spot-price check or to confirm the market before sizing or placing a trade. Read-only — never places orders. For historical OHLCV data use get_candles.', {
    symbol: z.string().describe('Trading pair in BASE/QUOTE format, e.g. "BTC/USDT" or "ETH/USDT".'),
    exchange: z.string().optional().describe('Optional exchange to price from: an exchange account ID from list_exchanges, or a platform name as list_exchanges shows it (e.g. "binance", "bybit"). Omit to use the default connected exchange.'),
  }, { title: 'Get Price', readOnlyHint: true, openWorldHint: true }, withErrorHandling(async ({ symbol, exchange }) => {
    // The route resolves an account only through `exchangeId`; `exchange` must
    // be a platform slug its exchange registry lists (e.g. "binance"). So an
    // account ID (a 24-hex ObjectId) goes as `exchangeId` and anything else as
    // a lowercased platform name.
    const params = new URLSearchParams({ symbol })
    if (exchange) {
      if (OBJECT_ID.test(exchange)) params.set('exchangeId', exchange)
      else params.set('exchange', exchange.toLowerCase())
    }
    const data = await api<any>(`/api/trading/price?${params}`)
    return jsonResult({ symbol: data.symbol, price: data.price, change24h: data.change24h, volume24h: data.volume24h })
  }))

  server.tool('get_candles', 'Fetch OHLCV (open/high/low/close/volume) candlestick data for a trading pair from a connected exchange. Use it to analyze price action, compute indicators, or ground a trading decision in real market data before backtesting or deploying a strategy. Returns the candles plus the latest candle and the high/low range over the window. Read-only — never places orders. Get exchange IDs from list_exchanges.', {
    symbol: z.string().describe('Trading pair in BASE/QUOTE format, e.g. "BTC/USDT" or "ETH/USDT".'),
    timeframe: z.enum(['1m', '5m', '15m', '1h', '4h', '1d']).default('1h').describe('Candle interval. One of 1m, 5m, 15m, 1h, 4h, 1d. Defaults to 1h.'),
    limit: z.number().min(1).max(500).default(100).describe('Number of most-recent candles to return, 1-500. Defaults to 100.'),
    exchange: z.string().optional().describe('Optional exchange account ID (from list_exchanges) to source candles from. Omit to use your first active connected exchange (public Binance data if you have none).'),
  }, { title: 'Get Candles', readOnlyHint: true, openWorldHint: true }, withErrorHandling(async ({ symbol, timeframe, limit, exchange }) => {
    // The route requires `exchangeId` (it ignores `exchange`). A bare platform
    // name like "binance" makes it look up any user's active account of that
    // name, so when none was given use the caller's own first active account
    // and fall back to the public 'binance' feed only when they have none.
    const exchangeId = exchange || await defaultExchangeId()
    const params = new URLSearchParams({ symbol, exchangeId, timeframe, limit: String(limit ?? 100) })
    const data = await api<any>(`/api/charts/candles?${params}`)
    // The route returns { success, data: { candles, usingFallback, ... } }.
    const payload = data?.data ?? data
    const candles: any[] = Array.isArray(payload?.candles) ? payload.candles : []
    const last = candles[candles.length - 1]
    const fallbackExchange = typeof payload?.fallbackExchange === 'string' ? payload.fallbackExchange.slice(0, 40) : undefined
    return jsonResult({
      symbol, timeframe, exchangeId, count: candles.length,
      // Copied by name: only the OHLCV numbers the route documents.
      latest: last ? { timestamp: last.timestamp, open: last.open, high: last.high, low: last.low, close: last.close, volume: last.volume } : undefined,
      range: candles.length ? {
        high: Math.max(...candles.map((c: any) => c.high)),
        low: Math.min(...candles.map((c: any) => c.low)),
      } : null,
      ...(payload?.usingFallback === true ? { usingFallback: true, ...(fallbackExchange ? { fallbackExchange } : {}) } : {}),
    })
  }))

  server.tool('list_exchanges', 'List your connected exchange accounts with their IDs, platform names, account labels, exchange slugs, account type, and status.', {}, withErrorHandling(async () => {
    const data = await api<any>('/api/exchanges')
    const exchanges = data.exchanges || data.docs || []
    if (!exchanges.length) return { content: [{ type: 'text' as const, text: 'No exchanges connected. Connect one at https://www.tradestaq.com/dashboard/exchanges' }] }
    // The web route's docs carry the platform in `name` (the ccxt slug) and no `platform`
    // field, so `platform` falls back to it. accountLabel and exchangeSlug are the other
    // names the `exchange` argument of search_markets and get_trade_history accepts.
    // isPaper is always a boolean: `e.isPaper || e.paperTrading` left it out for a live
    // account, so the list never said which account was live.
    return jsonResult(exchanges.map((e: any) => ({
      id: e.id || e._id,
      name: e.name,
      platform: e.platform || e.name,
      accountLabel: e.accountLabel,
      exchangeSlug: e.exchangeSlug,
      exchangeType: e.exchangeType,
      status: e.status,
      isPaper: e.isPaper === true || e.isPaper === 'true' || e.paperTrading === true,
    })))
  }))

  server.tool(
    'create_paper_exchange',
    'Create a paper-trading exchange with a simulated balance. No API keys required. Paper exchanges let agents test strategies, deploy bots, and place trades without risking real money. Recommended starting point for first-time users and any scope=mcp:paper workflow.\n\nRequires OAuth scope mcp:paper or mcp:live. Session-cookie users (dashboard) can always call this.',
    {
      platform: z.string().describe('Exchange slug, e.g. "binance", "bybit", "okx", "hyperliquid". Use list_exchanges or the web docs for supported options.'),
      exchangeType: z.enum(['spot', 'futures']).default('spot').describe('"spot" for cash trading, "futures" for leveraged/perps.'),
      accountLabel: z.string().optional().describe('Friendly name shown in dashboard and bot configs, e.g. "BTC Paper Test". Defaults to platform name.'),
      initialBalanceUsdt: z.number().positive().default(10000).describe('Simulated starting balance in USDT. Defaults to 10,000.'),
    },
    withErrorHandling(async ({ platform, exchangeType, accountLabel, initialBalanceUsdt }) => {
      const body = {
        name: platform.toLowerCase(),
        exchangeType,
        isPaper: true,
        accountLabel: accountLabel || `${platform} Paper`,
        // `exchangeSlug` is a required field on the Exchanges collection
        // (used to target this account from TradingView webhook alerts) --
        // the web wizard generates one client-side from the account label,
        // the server never does. Without it every create_paper_exchange call
        // fails with "The following field is invalid: Exchange Identifier
        // (Slug)". A random suffix avoids collisions across paper accounts
        // that share a platform (e.g. two "Bybit Paper" test accounts).
        exchangeSlug: `${platform.toLowerCase()}-paper-${randomBytes(3).toString('hex')}`,
        initialBalances: { USDT: initialBalanceUsdt },
      }
      const data = await api<any>('/api/exchanges', { method: 'POST', body })
      // Server returns { doc: <exchange> } (Payload convention). Fall back to
      // bare-doc or { exchange: ... } for forward compatibility.
      const ex = data?.doc || data?.exchange || data
      const id = ex?.id || ex?._id
      const persistedBalance = ex?.balances?.total?.USDT ?? ex?.initialBalances?.USDT
      return jsonResult({
        id,
        platform: ex?.name,
        exchangeType: ex?.exchangeType,
        accountLabel: ex?.accountLabel,
        isPaper: true,
        // Report what the server actually persisted — server may clamp/override.
        balanceUsdt: typeof persistedBalance === 'number' ? persistedBalance : initialBalanceUsdt,
        balanceSource: typeof persistedBalance === 'number' ? 'server' : 'requested',
        next: id
          ? `Paper exchange created. Use list_strategies or deploy_bot with exchange: "${id}" to start paper-trading.`
          : 'Paper exchange creation succeeded but the server response did not include an exchange ID. Call list_exchanges to find the new account.',
      })
    }),
  )

  server.tool('search_markets', 'Search the trading pairs of one of your connected exchange accounts (up to 20 matches): the venue\'s active markets of the account\'s type, spot pairs for a spot account and swaps/futures for a futures account. Read-only.', {
    query: z.string().describe('Search query (e.g. "BTC", "ETH/USDT")'),
    exchange: z.string().describe('One of your connected exchange accounts: its account ID from list_exchanges, or a platform name (e.g. "bybit"), account label or exchange slug as list_exchanges shows it. A name that matches more than one account (e.g. a paper and a live account on the same platform) is refused with the candidates listed: pass the account ID then.'),
  }, { title: 'Search Markets', readOnlyHint: true, openWorldHint: true }, withErrorHandling(async ({ query, exchange }) => {
    // The route (GET /api/exchanges/[id]/markets) resolves only an ACCOUNT ID
    // (Payload findByID): a platform name such as "bybit" got a 404. So a name
    // is resolved to the caller's one matching account first, and the ID goes
    // through pathId like any other.
    const exchangeId = await resolveExchangeId(exchange)
    // List mode (no `symbol` param) returns { symbols: string[], timeframes: string[] }:
    // plain unified-symbol strings, not objects. There's no separate base/quote/type
    // breakdown at this endpoint (that only comes back from the single-symbol query mode),
    // so derive it from the ccxt symbol format instead: "BTC/USDT" or
    // "BTC/USDC:USDC" (a ':SETTLE' suffix marks a swap/future).
    const data = await api<any>(`/api/exchanges/${pathId(exchangeId, 'id', 'exchange')}/markets`)
    const symbols: string[] = data.symbols || []
    const matches = symbols
      .filter((s) => s.toUpperCase().includes(query.toUpperCase()))
      .slice(0, 20)
      .map((symbol) => {
        const [base, quotePart] = symbol.split('/')
        const [quote, settle] = (quotePart || '').split(':')
        return { symbol, base, quote, type: settle ? 'swap' : 'spot' }
      })
    return {
      content: [{
        type: 'text' as const,
        text: matches.length
          ? JSON.stringify(matches, null, 2)
          : `No markets found matching "${query}".`,
      }],
    }
  }))
}
