import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    rmSync: vi.fn(),
    mkdirSync: vi.fn(),
  },
}))

// We need to reset modules between tests to clear the module-level _cache
beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

async function freshImport() {
  const configModule = await import('../src/config.js')
  const fsModule = await import('node:fs')
  return { configModule, fs: fsModule.default }
}

describe('loadConfig', () => {
  it('returns defaults when config file does not exist', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('ENOENT: no such file or directory')
    })

    const config = configModule.loadConfig()
    expect(config).toEqual({ baseUrl: 'https://www.tradestaq.com' })
  })

  it('parses valid JSON file', async () => {
    const { configModule, fs } = await freshImport()
    const stored = { token: 'abc123', baseUrl: 'https://custom.com', tokenExpiresAt: 9999999999999 }
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JSON.stringify(stored))

    const config = configModule.loadConfig()
    expect(config.token).toBe('abc123')
    expect(config.baseUrl).toBe('https://custom.com')
    expect(config.tokenExpiresAt).toBe(9999999999999)
  })

  it('returns defaults on corrupt JSON', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue('not valid json{{{')

    const config = configModule.loadConfig()
    expect(config).toEqual({ baseUrl: 'https://www.tradestaq.com' })
  })

  it('returns cached value on second call (readFileSync called once)', async () => {
    const { configModule, fs } = await freshImport()
    const stored = { token: 'tok1' }
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JSON.stringify(stored))

    configModule.loadConfig()
    configModule.loadConfig()

    expect(fs.readFileSync).toHaveBeenCalledTimes(1)
  })
})

describe('saveConfig', () => {
  it('writes JSON and sets cache', async () => {
    const { configModule, fs } = await freshImport()
    const config = { baseUrl: 'https://custom.example', token: 'newtoken' }

    configModule.saveConfig(config)

    expect(fs.mkdirSync).toHaveBeenCalledTimes(1)
    expect(fs.writeFileSync).toHaveBeenCalledTimes(1)
    const writtenJson = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(JSON.parse(writtenJson)).toEqual(config)

    // Verify cache is set: loadConfig should NOT call readFileSync
    const loaded = configModule.loadConfig()
    expect(loaded).toEqual(config)
    expect(fs.readFileSync).not.toHaveBeenCalled()
  })

  it.each([
    ['a trailing "/"', 'https://staging.example/', 'https://staging.example'],
    ['several trailing "/"', 'http://localhost:3002//', 'http://localhost:3002'],
    ['the apex host', 'https://tradestaq.com', 'https://www.tradestaq.com'],
    ['the apex host with a trailing "/"', 'https://tradestaq.com/', 'https://www.tradestaq.com'],
    ['surrounding whitespace', ' https://staging.example/ \n', 'https://staging.example'],
    ['"/ /" at the end', 'http://localhost:3002/ /', 'http://localhost:3002'],
    ['"/\\t/" at the end', 'http://localhost:3002/\t/', 'http://localhost:3002'],
    ['"/ / /" at the end', 'http://localhost:3002/ / /', 'http://localhost:3002'],
  ])('writes and caches the base URL normalized (%s)', async (_name, baseUrl, expected) => {
    const { configModule, fs } = await freshImport()

    configModule.saveConfig({ baseUrl, token: 'newtoken' })

    const writtenJson = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(JSON.parse(writtenJson)).toEqual({ baseUrl: expected, token: 'newtoken' })
    expect(configModule.loadConfig()).toEqual({ baseUrl: expected, token: 'newtoken' })
    expect(fs.readFileSync).not.toHaveBeenCalled()
  })

  it.each([
    ['empty', ''],
    ['only spaces', '   '],
    ['only a tab', '\t'],
    ['only "/"', '/'],
    ['spaces and "/"', ' / / '],
  ])('does not store a base URL that is %s once normalized', async (_name, baseUrl) => {
    const { configModule, fs } = await freshImport()
    const prev = process.env.TRADESTAQ_BASE_URL
    delete process.env.TRADESTAQ_BASE_URL
    try {
      configModule.saveConfig({ baseUrl, token: 'newtoken' })
      const writtenJson = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls[0][1]
      // Written without it: loadConfig then reads the default.
      expect(JSON.parse(writtenJson)).toEqual({ token: 'newtoken' })
      expect(configModule.loadConfig()).toEqual({ baseUrl: 'https://www.tradestaq.com', token: 'newtoken' })

      // With the environment override set, the cached copy holds it, as loadConfig would read.
      process.env.TRADESTAQ_BASE_URL = 'https://staging.example/'
      configModule.saveConfig({ baseUrl, token: 'newtoken' })
      expect(configModule.loadConfig().baseUrl).toBe('https://staging.example')
    } finally {
      if (prev === undefined) delete process.env.TRADESTAQ_BASE_URL
      else process.env.TRADESTAQ_BASE_URL = prev
    }
  })
})

describe('clearToken', () => {
  it('removes token and tokenExpiresAt but preserves baseUrl', async () => {
    const { configModule, fs } = await freshImport()
    const stored = { token: 'abc', baseUrl: 'https://custom.com', tokenExpiresAt: 123456 }
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JSON.stringify(stored))

    configModule.clearToken()

    expect(fs.writeFileSync).toHaveBeenCalledTimes(1)
    const writtenJson = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls[0][1]
    const saved = JSON.parse(writtenJson)
    expect(saved.token).toBeUndefined()
    expect(saved.tokenExpiresAt).toBeUndefined()
    expect(saved.baseUrl).toBe('https://custom.com')
  })

  it('also clears cached oauthClientId so scope-upgrade re-auths work cleanly', async () => {
    const { configModule, fs } = await freshImport()
    const stored = {
      token: 'abc',
      baseUrl: 'https://custom.example',
      tokenExpiresAt: 123456,
      oauthClientId: 'client_old_registered_with_paper_scope',
      oauthClientIdForBaseUrl: 'https://custom.example',
    }
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JSON.stringify(stored))

    configModule.clearToken()

    const writtenJson = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls[0][1]
    const saved = JSON.parse(writtenJson)
    expect(saved.oauthClientId).toBeUndefined()
    expect(saved.oauthClientIdForBaseUrl).toBeUndefined()
    // A non-apex, user-chosen baseUrl must survive logout untouched.
    expect(saved.baseUrl).toBe('https://custom.example')
  })
})

describe('normalizeBaseUrl (apex→www)', () => {
  it('rewrites the apex host to www (bearer-stripping 301 guard)', async () => {
    const { configModule } = await freshImport()
    expect(configModule.normalizeBaseUrl('https://tradestaq.com')).toBe('https://www.tradestaq.com')
    expect(configModule.normalizeBaseUrl('https://tradestaq.com/api/v1/user/me')).toBe(
      'https://www.tradestaq.com/api/v1/user/me',
    )
  })

  it('leaves www and non-apex hosts untouched', async () => {
    const { configModule } = await freshImport()
    expect(configModule.normalizeBaseUrl('https://www.tradestaq.com')).toBe('https://www.tradestaq.com')
    expect(configModule.normalizeBaseUrl('https://staging.tradestaq.com')).toBe('https://staging.tradestaq.com')
    expect(configModule.normalizeBaseUrl('https://custom.example')).toBe('https://custom.example')
    expect(configModule.normalizeBaseUrl('http://localhost:3002')).toBe('http://localhost:3002')
  })

  it('drops a trailing "/" so paths are not appended after a double slash', async () => {
    const { configModule } = await freshImport()
    expect(configModule.normalizeBaseUrl('https://www.tradestaq.com/')).toBe('https://www.tradestaq.com')
    expect(configModule.normalizeBaseUrl('https://www.tradestaq.com//')).toBe('https://www.tradestaq.com')
    expect(configModule.normalizeBaseUrl('https://tradestaq.com/')).toBe('https://www.tradestaq.com')
    expect(configModule.normalizeBaseUrl('http://localhost:3002/')).toBe('http://localhost:3002')
  })

  it('drops surrounding whitespace', async () => {
    const { configModule } = await freshImport()
    expect(configModule.normalizeBaseUrl(' https://tradestaq.com/ ')).toBe('https://www.tradestaq.com')
    expect(configModule.normalizeBaseUrl('https://staging.example/\n')).toBe('https://staging.example')
  })

  it.each([
    ['"/ /"', 'http://localhost:3002/ /', 'http://localhost:3002'],
    ['"/\\t/"', 'http://localhost:3002/\t/', 'http://localhost:3002'],
    ['"/ / /"', 'http://localhost:3002/ / /', 'http://localhost:3002'],
    ['"/\\u00a0/"', 'http://localhost:3002/\u00a0/', 'http://localhost:3002'],
    ['" / " on the apex host', 'https://tradestaq.com / ', 'https://www.tradestaq.com'],
    ['only spaces', '   ', ''],
    ['only "/" and spaces', ' / / ', ''],
  ])('drops a trailing run of whitespace and "/" (%s), and normalizing again changes nothing', async (_name, input, expected) => {
    const { configModule } = await freshImport()
    const once = configModule.normalizeBaseUrl(input)
    expect(once).toBe(expected)
    expect(configModule.normalizeBaseUrl(once)).toBe(once)
  })

  it.each([
    ['empty', ''],
    ['whitespace only', ' \t '],
    ['only "/"', '/'],
    ['not a string', null],
  ])('loadConfig uses the default when the config file\'s baseUrl is %s', async (_name, baseUrl) => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JSON.stringify({ baseUrl }))
    const prev = process.env.TRADESTAQ_BASE_URL
    delete process.env.TRADESTAQ_BASE_URL
    try {
      expect(configModule.loadConfig().baseUrl).toBe('https://www.tradestaq.com')
    } finally {
      if (prev !== undefined) process.env.TRADESTAQ_BASE_URL = prev
    }
  })

  it('loadConfig ignores a whitespace-only env override', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JSON.stringify({ baseUrl: 'https://custom.example/' }))
    const prev = process.env.TRADESTAQ_BASE_URL
    process.env.TRADESTAQ_BASE_URL = '  '
    try {
      expect(configModule.loadConfig().baseUrl).toBe('https://custom.example')
    } finally {
      if (prev === undefined) delete process.env.TRADESTAQ_BASE_URL
      else process.env.TRADESTAQ_BASE_URL = prev
    }
  })

  it('loadConfig drops a trailing "/" from the env override', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('ENOENT')
    })
    const prev = process.env.TRADESTAQ_BASE_URL
    process.env.TRADESTAQ_BASE_URL = 'https://staging.example/'
    try {
      expect(configModule.loadConfig().baseUrl).toBe('https://staging.example')
    } finally {
      if (prev === undefined) delete process.env.TRADESTAQ_BASE_URL
      else process.env.TRADESTAQ_BASE_URL = prev
    }
  })

  it('loadConfig normalizes an apex baseUrl from the config file', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
      JSON.stringify({ baseUrl: 'https://tradestaq.com' }),
    )
    expect(configModule.loadConfig().baseUrl).toBe('https://www.tradestaq.com')
  })

  it('loadConfig normalizes an apex baseUrl from the env override', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('ENOENT')
    })
    const prev = process.env.TRADESTAQ_BASE_URL
    process.env.TRADESTAQ_BASE_URL = 'https://tradestaq.com'
    try {
      expect(configModule.loadConfig().baseUrl).toBe('https://www.tradestaq.com')
    } finally {
      if (prev === undefined) delete process.env.TRADESTAQ_BASE_URL
      else process.env.TRADESTAQ_BASE_URL = prev
    }
  })
})

describe('isAuthenticated', () => {
  it('returns false when no token', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JSON.stringify({ baseUrl: 'https://tradestaq.com' }))

    expect(configModule.isAuthenticated()).toBe(false)
  })

  it('returns false when token is expired', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
      JSON.stringify({ token: 'tok', tokenExpiresAt: Date.now() - 10000 }),
    )

    expect(configModule.isAuthenticated()).toBe(false)
  })

  it('returns true when token is valid and not expired', async () => {
    const { configModule, fs } = await freshImport()
    ;(fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
      JSON.stringify({ token: 'eyJhbGciOiJIUzI1NiJ9.test-token-value', tokenExpiresAt: Date.now() + 60000 }),
    )

    expect(configModule.isAuthenticated()).toBe(true)
  })
})
