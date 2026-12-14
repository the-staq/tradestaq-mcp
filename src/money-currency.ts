// The currency of a market's money, read from its symbol (quote-currency program, Q10).
//
// TradeStaq's money figures (PnL, fees, margin) are in the market's MONEY currency: the settle currency of a contract
// (BTC/USDT:USDT -> USDT; an inverse BTC/USD:BTC -> BTC) and the quote of a spot pair (BTC/EUR -> EUR). Prices and notionals
// are in the QUOTE currency. This mirrors the server's own rule (src/lib/money/currency.ts, aggregate.ts) so a row the server
// sends without a `currency` still says its unit. '' = the symbol does not say: callers leave the field out rather than guess.

const QUOTES = ['FDUSD', 'USDT', 'USDC', 'BUSD', 'TUSD', 'USDE', 'DAI', 'USD', 'EUR', 'GBP', 'TRY', 'BRL', 'JPY', 'AUD', 'BTC', 'ETH', 'BNB']

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function parts(symbol: unknown): { quote: string, settle: string } {
  const s = text(symbol)
  const slash = s.indexOf('/')
  if (slash >= 0) {
    const rest = s.slice(slash + 1)
    const colon = rest.indexOf(':')
    const quote = (colon < 0 ? rest : rest.slice(0, colon)).trim().toUpperCase()
    // A dated future's settle carries its expiry (BTC/USDT:USDT-251226), an option its strike and side too.
    const settle = colon < 0 ? '' : rest.slice(colon + 1).replace(/-\d{6}(-.*)?$/, '').trim().toUpperCase()
    return { quote, settle }
  }
  // A legacy symbol without a slash (BTCUSDT): a known quote suffix, with a base left in front of it.
  const u = s.toUpperCase().replace(/\.(P|PERP)$/, '')
  for (const q of QUOTES) if (u.length > q.length + 1 && u.endsWith(q)) return { quote: q, settle: '' }
  return { quote: '', settle: '' }
}

/** The currency PnL, fees and margin of the market are in: the settle currency of a contract, else the quote. '' unknown. */
export function moneyCurrencyOf(symbol: unknown): string {
  const { quote, settle } = parts(symbol)
  return settle || quote
}

/** The currency prices and notionals of the market are in. '' unknown. */
export function quoteCurrencyOf(symbol: unknown): string {
  return parts(symbol).quote
}
