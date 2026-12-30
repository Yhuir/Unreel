import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudError } from '@unreel/core'
import { afterEach, expect, it, vi } from 'vitest'
import { commercialApiUrl, validateCommercialApiUrl } from '../src/main/release-config'
import { SettingsStore } from '../src/main/settings'
import { controller } from '../src/worker/controller'
import { accountDisabled, accountRateLimited } from '../src/shared/account-messages'
import type { WorkerMessage } from '../src/shared/contracts'

const url = 'https://release.example'
const prefs = { base: '', cloud: url, protocol: 'openai' } as const
const vault = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (value: string) => Buffer.from(value),
  decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false }),
}
const user = {
  id: randomUUID(),
  email: 'member@example.com',
  credits: 10,
  plan: 'monthly',
  status: 'active',
  subscriptionStatus: 'active',
  subscriptionRenewsAt: '2027-01-20T12:00:00.000Z',
  hasBillingCustomer: true,
}
const auth = {
  type: 'auth',
  action: 'login',
  cloud: 'https://development.example',
  email: user.email,
  password: 'fixture-password',
} as const
const tokens = { url, token: 'test-session' }
const session = Buffer.from(JSON.stringify(tokens)).toString('base64')
const logs = Array.from({ length: 12 }, (_, i) => ({
  id: randomUUID(),
  type: 'purchase',
  delta: i,
  balanceAfter: i * 2,
  createdAt: '2027-01-19T12:00:00.000Z',
  idempotencyKey: 'private-test-order',
}))
const catalog = [{ product: 'plus', credits: 150, yuan: 49, checkoutConfigured: true }]

async function withStore(run: (store: SettingsStore, file: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'unreel-commercial-'))
  const file = join(dir, 'settings.json')
  try {
    await run(new SettingsStore(file, vault, url), file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('uses the compiled URL in packaged builds and limits runtime overrides to unpackaged builds', () => {
  vi.stubEnv('UNREEL_COMMERCIAL_API_URL', 'http://127.0.0.1:7211')
  expect(commercialApiUrl(true)).toBeUndefined()
  expect(commercialApiUrl(false)).toBe('http://127.0.0.1:7211')
  vi.stubGlobal('__UNREEL_COMMERCIAL_API_URL__', 'https://release.example/gateway/')
  expect(commercialApiUrl(true)).toBe('https://release.example/gateway')
  expect(commercialApiUrl(false)).toBe('https://release.example/gateway')
  expect(validateCommercialApiUrl('http://localhost:7211', true)).toBe('http://localhost:7211')
})

it.each([
  'http://on-the-network.example',
  'http://127.0.0.2',
  'http://127.1',
  'http://localhost.example',
  'http://[::1]',
  'https://user:pass@release.example',
  'https://release.example/#',
  'https://release.example/?',
  'file:///tmp/gateway',
])('rejects an invalid commercial gateway even in development (%s)', (input) => {
  expect(() => validateCommercialApiUrl(input, true)).toThrow('UNREEL_COMMERCIAL_API_URL')
})

it('requires HTTPS for compiled settings', () => {
  expect(() => validateCommercialApiUrl('http://127.0.0.1:7211')).toThrow('HTTPS')
})

it('normalizes the stored gateway on first commercial launch and discards old credentials', async () => {
  await withStore(async (store, file) => {
    const old = {
      director: 'gemini',
      cloud: auth.cloud,
      base: 'https://byok.example',
      protocol: 'gemini',
      encrypted: 'legacy-key',
      session,
    }
    await writeFile(file, JSON.stringify(old))
    const [first, second] = await Promise.all([store.read(), store.read()])
    expect(first).toEqual(second)
    expect(first).toMatchObject({ commercial: true, cloud: url, director: 'cloud' })
    expect(first.hasSession).toBeUndefined()
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...prefs, director: 'cloud' })
  })
})

it('removes legacy BYOK fields even when the stored gateway and director are already correct', async () => {
  await withStore(async (store, file) => {
    const normalized = { ...prefs, director: 'cloud', session }
    await writeFile(
      file,
      JSON.stringify({ ...normalized, base: 'https://byok.example', encrypted: 'legacy-key' }),
    )
    expect(await store.read(false)).toMatchObject({ commercial: true, hasKey: false, hasSession: true })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(normalized)
  })
})

it('locks the release URL across disk load, save and auth, preserves offline mode and strips BYOK', async () => {
  await withStore(async (store, file) => {
    expect(await store.read()).toMatchObject({ ...prefs, commercial: true, director: 'cloud' })
    for (const director of ['antigravity', 'openai', 'gemini', 'cloud', 'local']) {
      await writeFile(
        file,
        JSON.stringify({
          director,
          cloud: auth.cloud,
          protocol: 'gemini',
          base: 'https://byok.example',
          encrypted: 'secret',
          session,
        }),
      )
      expect(await store.read()).toEqual({
        ...prefs,
        commercial: true,
        director: director === 'local' ? 'local' : 'cloud',
        hasKey: false,
        secure: true,
      })
    }
    expect(await store.connection()).toEqual({ director: 'local', env: {} })
    await store.save({ ...prefs, director: 'antigravity', cloud: auth.cloud, key: 'ignored' })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...prefs, director: 'cloud' })
    await store.save({ ...prefs, director: 'local' })
    const fetch = vi.fn(async (endpoint: string) => {
      if (endpoint === url + '/v1/auth/login') return Response.json({ user, token: tokens.token })
      if (endpoint === url + '/v1/me') return Response.json({ user, logs })
      if (endpoint === url + '/v1/billing/catalog') return Response.json({ products: catalog })
      throw new Error('Unexpected URL')
    })
    vi.stubGlobal('fetch', fetch)
    const result = await store.authenticate(auth)
    expect(result).toMatchObject({
      ...prefs,
      director: 'local',
      hasSession: true,
      account: user,
      billing: catalog,
    })
    expect(result.logs).toHaveLength(10)
    expect(JSON.stringify(result)).not.toContain('private-test-order')
    expect(fetch.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      url + '/v1/auth/login',
      url + '/v1/billing/catalog',
      url + '/v1/me',
    ])
    await store.save({ ...prefs, director: 'cloud', cloud: auth.cloud })
    expect(await store.connection()).toMatchObject({ director: 'cloud', cloud: tokens })
  })
})

it('shares pending requests and expires the per-session snapshot after nine seconds', async () => {
  await withStore(async (store, file) => {
    await writeFile(file, JSON.stringify({ ...prefs, director: 'cloud', session }))
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const deferred = Promise.withResolvers<Response>()
    const endpoint = vi
      .fn<() => Promise<Response>>()
      .mockReturnValueOnce(deferred.promise)
      .mockImplementation(async () => Response.json({ user, logs }))
    vi.stubGlobal('fetch', (path: string) =>
      path.endsWith('/me') ? endpoint() : Promise.resolve(Response.json({ products: catalog })),
    )
    const first = store.read()
    const second = store.read()
    await vi.waitFor(() => expect(endpoint).toHaveBeenCalledOnce())
    deferred.resolve(Response.json({ user, logs }))
    expect(await first).toEqual(await second)
    clock.mockReturnValue(9_999)
    await store.read()
    expect(endpoint).toHaveBeenCalledOnce()
    clock.mockReturnValue(10_000)
    await store.read()
    expect(endpoint).toHaveBeenCalledTimes(2)
    await store.read(true, { force: true })
    expect(endpoint).toHaveBeenCalledTimes(3)
  })
})

it.each(['HTTP 500', 'network error'])('retries /me immediately after a %s', async (failure) => {
  await withStore(async (store, file) => {
    await writeFile(file, JSON.stringify({ ...prefs, director: 'cloud', session }))
    vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const readMe = vi.fn(async () => Response.json({ user, logs }))
    if (failure === 'HTTP 500')
      readMe.mockResolvedValueOnce(Response.json({ error: 'internal_error' }, { status: 500 }))
    else readMe.mockRejectedValueOnce(new TypeError('fetch failed'))
    vi.stubGlobal('fetch', (path: string) =>
      path.endsWith('/me') ? readMe() : Promise.resolve(Response.json({ products: catalog })),
    )
    expect(await store.read()).toMatchObject({ accountError: expect.any(String) })
    expect(await store.read()).toMatchObject({ account: user, billing: catalog })
    expect(readMe).toHaveBeenCalledTimes(2)
  })
})

it('retries an incomplete snapshot after a forced refresh fails to load the billing catalog', async () => {
  await withStore(async (store, file) => {
    await writeFile(file, JSON.stringify({ ...prefs, director: 'cloud', session }))
    vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const readCatalog = vi.fn(async () => Response.json({ products: catalog }))
    const readMe = vi.fn(async () => Response.json({ user, logs }))
    vi.stubGlobal('fetch', (path: string) => (path.endsWith('/me') ? readMe() : readCatalog()))

    expect(await store.read()).toMatchObject({ account: user, billing: catalog })
    readCatalog.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }))
    expect(await store.read(true, { force: true })).toMatchObject({ account: user, billing: undefined })
    expect(await store.read()).toMatchObject({ account: user, billing: catalog })
    expect(readMe).toHaveBeenCalledTimes(3)
    expect(readCatalog).toHaveBeenCalledTimes(3)
  })
})

it('releases the single-flight request even when snapshot loading rejects unexpectedly', async () => {
  await withStore(async (store, file) => {
    await writeFile(file, JSON.stringify({ ...prefs, director: 'cloud', session }))
    const failure = new Error('unexpected snapshot rejection')
    const fetchAccount = vi
      .spyOn(store as unknown as { fetchAccount: () => Promise<unknown> }, 'fetchAccount')
      .mockRejectedValueOnce(failure)
    vi.stubGlobal('fetch', async (path: string) =>
      Response.json(path.endsWith('/me') ? { user, logs } : { products: catalog }),
    )
    await expect(store.read()).rejects.toBe(failure)
    expect(await store.read()).toMatchObject({ account: user, billing: catalog })
    expect(fetchAccount).toHaveBeenCalledTimes(2)
  })
})

it.each([
  [403, 'account_disabled', accountDisabled],
  [429, 'rate_limited', accountRateLimited],
] as const)(
  'maps HTTP %s to the same message during auth, refresh, checkout and generation',
  async (status, error, message) => {
    await withStore(async (store, file) => {
      await writeFile(file, JSON.stringify({ ...prefs, director: 'cloud', session }))
      vi.stubGlobal('fetch', async () => Response.json({ error }, { status }))
      await expect(store.authenticate(auth)).rejects.toThrow(message)
      expect(await store.read()).toMatchObject({ accountError: message })
      await expect(store.billingUrl({ type: 'openCheckout', product: 'plus' })).rejects.toThrow(message)
    })
    const results: WorkerMessage[] = []
    await controller(
      async () => {
        throw new CloudError(status)
      },
      (event) => results.push(event),
    )({
      type: 'run',
      cache: '',
      job: {
        type: 'generate',
        env: {},
        director: 'cloud',
        options: { titleCard: null, durationSec: 50, gradeId: 'south-sun', musicTrackId: 'gondola' },
      },
    })
    expect(results).toEqual([{ type: 'result', reply: { type: 'error', message } }])
  },
)
