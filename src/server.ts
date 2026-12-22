import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerAuthTools } from './tools/auth.js'
import { registerMarketTools } from './tools/market.js'
import { registerPortfolioTools } from './tools/portfolio.js'
import { registerStrategyTools } from './tools/strategy.js'
import { registerStrategyLabTools } from './tools/strategy-lab.js'
import { registerBacktestTools } from './tools/backtest.js'
import { registerBotTools } from './tools/bot.js'
import { registerTradeTools } from './tools/trades.js'
import { registerShareTools } from './tools/share.js'
import { registerWebhookTools } from './tools/webhooks.js'
import { registerCopyTradingTools } from './tools/copy-trading.js'
import { registerAdvisorTools } from './tools/advisor.js'
import { registerPrompts } from './prompts/index.js'
import { registerResources } from './resources/index.js'
import { loadConfig } from './config.js'
import { trustedApiOrigin } from './base-url.js'

/** The MCP server with every tool, prompt and resource. Building it has no side effects. */
export function createServer(transport: 'http' | 'stdio', version: string): McpServer {
  const server = new McpServer(
    { name: 'tradestaq', version },
    { capabilities: { logging: {} } },
  )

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
  registerPrompts(server)
  registerResources(server)

  return server
}

/**
 * The authorization server the hosted server advertises (/.well-known/oauth-protected-resource):
 * the API base URL it sends bearers to, if that is an allowed origin (base-url.ts), else
 * undefined. Clients are sent there to sign in, so it gets the same check as a token.
 */
export function hostedAuthorizationServer(): string | undefined {
  return trustedApiOrigin(loadConfig().baseUrl)
}
