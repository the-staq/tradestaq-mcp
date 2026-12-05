import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerBacktestTools } from '../src/tools/backtest.js'

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }))
vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js')
  return { ...actual, api: mockApi }
})

beforeEach(() => {
  vi.clearAllMocks()
})

function getToolHandler(name: string) {
  const server = new McpServer(
    { name: 'test-server', version: '0.0.1' },
    { capabilities: { logging: {} } },
  )
  const toolSpy = vi.spyOn(server, 'tool')
  registerBacktestTools(server)
  const call = toolSpy.mock.calls.find((c) => c[0] === name)
  if (!call) throw new Error(`tool ${name} was not registered`)
  return call[call.length - 1] as (args: any) => Promise<any>
}

async function jsonOf(result: any) {
  return JSON.parse(result.content[0].text)
}

// Strategy and backtest IDs in the shape the server gives them (MongoDB ObjectIds).
const STRATEGY_1 = '6a1000000000000000000001'
const STRATEGY_2 = '6a1000000000000000000002'
const STRATEGY_3 = '6a1000000000000000000003'
const STRATEGY_4 = '6a1000000000000000000004'
const JOB_1 = '6b1000000000000000000001'
const JOB_2 = '6b1000000000000000000002'
const JOB_3 = '6b1000000000000000000003'
const JOB_4 = '6b1000000000000000000004'
const JOB_5 = '6b1000000000000000000005'
const JOB_6 = '6b1000000000000000000006'
const BACKTEST_7 = '6b1000000000000000000007'
const BACKTEST_8 = '6b1000000000000000000008'

// The real backtest completion metrics: GET /api/backtests/:id returns them
// flat under `metrics`, keyed totalReturnPercent/maxDrawdownPercent/etc --
// not nested in a `results` wrapper (that field never exists) and not keyed
// roi/maxDrawdown/totalPnl as the tool previously assumed.
const REAL_METRICS = {
  totalReturnPercent: -6.05,
  winRate: 37.0,
  totalTrades: 135,
  maxDrawdownPercent: 7.98,
  sharpeRatio: 0.42,
  profitFactor: 0.88,
}

describe('what_if_backtest', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('names the backtest with the real (owned) strategy name, and maps real completion metrics', async () => {
    mockApi
      .mockResolvedValueOnce({ data: { name: 'GridRunner' } }) // resolveStrategyName: owner-authoritative
      .mockResolvedValueOnce({ id: JOB_1 }) // POST /api/backtests
      .mockResolvedValueOnce({ status: 'completed', metrics: REAL_METRICS }) // poll

    const handler = getToolHandler('what_if_backtest')
    const promise = handler({ strategyId: STRATEGY_1, symbol: 'ETH/USDT:USDT', exchange: 'ex1', timeframe: '1h', period: '3m', initialBalance: 10000 })
    await vi.advanceTimersByTimeAsync(3000)
    const result = await promise

    // Real strategy name in the backtest's name, not "MCP Backtest ..."
    const [, postOpts] = mockApi.mock.calls[1]
    expect(postOpts.body.name).toBe('GridRunner — ETH/USDT:USDT 3m')

    const body = await jsonOf(result)
    expect(body.status).toBe('completed')
    expect(body.metrics).toEqual(REAL_METRICS)
    expect(body.equity).toEqual({ start: 10000, end: 10000 * (1 - 0.0605) })
    expect(mockApi.mock.calls[2][0]).toBe(`/api/backtests/${JOB_1}`)
  })

  it.each([
    ['a ".." path', '../bots'],
    ['an ID followed by a query', `${JOB_1}?x=1`],
    ['an ID followed by a fragment', `${JOB_1}#x`],
    ['an ID followed by a path', `${JOB_1}/../../bots`],
    ['an ID followed by a space', `${JOB_1} /..`],
    ['a value that is not an ID', 'job-1'],
    ['a number', 42],
  ])('refuses a job ID that is %s before polling', async (_name, jobId) => {
    mockApi
      .mockResolvedValueOnce({ data: { name: 'Strat' } })
      .mockResolvedValueOnce({ id: jobId })
      .mockResolvedValue({ status: 'completed', metrics: REAL_METRICS })

    const handler = getToolHandler('what_if_backtest')
    const promise = handler({ strategyId: STRATEGY_1, symbol: 'BTC/USDT', exchange: 'ex1', timeframe: '1h', period: '3m', initialBalance: 10000 })
    let settled = false
    promise.finally(() => { settled = true })
    // Refused at once, without waiting for the first poll (3s).
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(true)
    const result = await promise

    expect(result.isError).toBe(true)
    const { error } = await jsonOf(result)
    expect(error.code).toBe('INVALID_ARGUMENTS')
    expect(error.message.startsWith('Invalid identifier for jobId: expected a 24-character hexadecimal ID')).toBe(true)
    // The name lookup and the POST; no poll.
    expect(mockApi).toHaveBeenCalledTimes(2)
  })

  it('falls back to the marketplace strategy name on a 403 (not the owner)', async () => {
    const { ApiError } = await import('../src/api.js')
    mockApi
      .mockRejectedValueOnce(new ApiError(403, 'HTTP_403', 'Forbidden', false))
      .mockResolvedValueOnce({ doc: { name: 'GhostRider' } })
      .mockResolvedValueOnce({ id: JOB_2 })
      .mockResolvedValueOnce({ status: 'completed', metrics: {} })

    const handler = getToolHandler('what_if_backtest')
    const promise = handler({ strategyId: STRATEGY_2, symbol: 'BTC/USDT', exchange: 'ex1', timeframe: '1h', period: '3m', initialBalance: 10000 })
    await vi.advanceTimersByTimeAsync(3000)
    await promise

    const [, postOpts] = mockApi.mock.calls[2]
    expect(postOpts.body.name).toBe('GhostRider — BTC/USDT 3m')
  })

  it('omits equity.end (does not fabricate a number) when totalReturnPercent is missing', async () => {
    mockApi
      .mockResolvedValueOnce({ data: { name: 'Strat' } })
      .mockResolvedValueOnce({ id: JOB_3 })
      .mockResolvedValueOnce({ status: 'completed', metrics: {} })

    const handler = getToolHandler('what_if_backtest')
    const promise = handler({ strategyId: STRATEGY_3, symbol: 'BTC/USDT', exchange: 'ex1', timeframe: '1h', period: '3m', initialBalance: 10000 })
    await vi.advanceTimersByTimeAsync(3000)
    const result = await promise

    const body = await jsonOf(result)
    expect(body.equity).toEqual({ start: 10000, end: undefined })
  })

  it('surfaces a failed backtest as an error', async () => {
    mockApi
      .mockResolvedValueOnce({ data: { name: 'Strat' } })
      .mockResolvedValueOnce({ id: JOB_4 })
      .mockResolvedValueOnce({ status: 'failed', error: 'Strategy code threw an error' })

    const handler = getToolHandler('what_if_backtest')
    const promise = handler({ strategyId: STRATEGY_4, symbol: 'BTC/USDT', exchange: 'ex1', timeframe: '1h', period: '3m', initialBalance: 10000 })
    await vi.advanceTimersByTimeAsync(3000)
    const result = await promise

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('Strategy code threw an error')
  })
})

describe('get_backtest_results', () => {
  it('maps real completion metrics (not results.roi/maxDrawdown)', async () => {
    mockApi.mockResolvedValueOnce({ status: 'completed', metrics: REAL_METRICS })

    const handler = getToolHandler('get_backtest_results')
    const result = await handler({ jobId: JOB_5 })

    const body = await jsonOf(result)
    expect(body.status).toBe('completed')
    expect(body.metrics).toEqual(REAL_METRICS)
  })

  it('reports pending status without metrics when not yet completed', async () => {
    mockApi.mockResolvedValueOnce({ status: 'running' })

    const handler = getToolHandler('get_backtest_results')
    const result = await handler({ jobId: JOB_6 })

    expect(result.content[0].text).toContain('running')
  })
})

describe('export_backtest', () => {
  it('maps real completion metrics and returns export links', async () => {
    mockApi.mockResolvedValueOnce({ status: 'completed', metrics: REAL_METRICS })

    const handler = getToolHandler('export_backtest')
    const result = await handler({ id: BACKTEST_7 })

    const body = await jsonOf(result)
    expect(body.metrics).toEqual(REAL_METRICS)
    expect(body.exportLinks).toEqual({ csv: `/api/backtests/${BACKTEST_7}/export/csv`, pdf: `/api/backtests/${BACKTEST_7}/export/pdf` })
  })

  it('refuses to export a backtest that has not completed', async () => {
    mockApi.mockResolvedValueOnce({ status: 'running' })

    const handler = getToolHandler('export_backtest')
    const result = await handler({ id: BACKTEST_8 })

    expect(result.content[0].text).toContain('not completed yet');
  })
})
