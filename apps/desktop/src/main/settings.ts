import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { SafeStorage } from 'electron'
import { z } from 'zod'
import { accountDisabled, accountRateLimited } from '../shared/account-messages.js'
import {
  account,
  billingProduct,
  creditLog,
  signIn,
  preferences,
  type Command,
  type Save,
  type Settings,
} from '../shared/contracts.js'

type Vault = Pick<SafeStorage, 'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>
const stored = preferences.extend({ encrypted: z.string().optional(), session: z.string().optional() })
const sessionData = z.strictObject({ url: z.string(), token: z.string().min(1).max(8192) })
const api = (base: string) => base.replace(/\/$/, '') + '/v1'
const cooldownMs = 9000
type AccountSnapshot = Pick<Settings, 'account' | 'accountError' | 'logs' | 'billing'>
type BillingRequest = Extract<Command, { type: 'openCheckout' | 'openPortal' }>
export class AccountError extends Error {}

function accountFailure(status: number, fallback: string) {
  if (status === 403) return new AccountError(accountDisabled)
  if (status === 429) return new AccountError(accountRateLimited)
  return new AccountError(fallback)
}

export class SettingsStore {
  private releaseMigration?: Promise<void>
  private accountRevision = 0
  private accountCache?: { key: string; expires: number; snapshot: AccountSnapshot }
  private accountFlight?: { key: string; revision: number; response: Promise<AccountSnapshot> }

  constructor(
    private path: string,
    private vault: Vault,
    private commercialUrl?: string,
  ) {}

  private normalize(value: z.infer<typeof stored>): z.infer<typeof stored> {
    if (!this.commercialUrl) return value
    return {
      director: value.director === 'local' ? 'local' : 'cloud',
      base: '',
      protocol: 'openai',
      cloud: this.commercialUrl,
      session: value.cloud === this.commercialUrl ? value.session : undefined,
    }
  }

  private async readStored(recover: boolean): Promise<z.infer<typeof stored> & { damaged?: true }> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      return stored.parse(raw)
    } catch (error) {
      const defaults = {
        director: this.commercialUrl ? 'cloud' : 'local',
        base: '',
        cloud: this.commercialUrl ?? '',
        protocol: 'openai',
      } as const
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults
      if (recover && (error instanceof SyntaxError || error instanceof z.ZodError))
        return { ...defaults, damaged: true }
      throw error
    }
  }

  private async migrateRelease() {
    const value = await this.readStored(true)
    if (value.damaged) return
    const normalized = this.normalize(value)
    if (
      value.cloud !== normalized.cloud ||
      value.director !== normalized.director ||
      value.base !== normalized.base ||
      value.protocol !== normalized.protocol ||
      value.encrypted !== undefined
    ) {
      await this.write(normalized)
    }
  }

  private async load(recover = false): Promise<z.infer<typeof stored> & { damaged?: true }> {
    if (this.commercialUrl) {
      this.releaseMigration ??= this.migrateRelease().catch((error: unknown) => {
        this.releaseMigration = undefined
        throw error
      })
      await this.releaseMigration
    }
    const { damaged, ...value } = await this.readStored(recover)
    return { ...this.normalize(value), ...(damaged && { damaged }) }
  }
  private async openSession(url: string, session?: string) {
    if (!session || !(await this.vault.isAsyncEncryptionAvailable()))
      throw new AccountError(this.commercialUrl ? '请先登录云端账号。' : '请在设置中登录云端账号。')
    const decrypted = await this.vault.decryptStringAsync(Buffer.from(session, 'base64'))
    const data = sessionData.parse(JSON.parse(decrypted.result))
    if (data.url !== url) throw new AccountError('云端地址已变更，请重新登录。')
    return data
  }
  async read(refresh = true, { force = false, throttle = !!this.commercialUrl } = {}): Promise<Settings> {
    const { encrypted, session, ...prefs } = await this.load(true)
    const result: Settings = {
      ...prefs,
      commercial: !!this.commercialUrl,
      hasKey: !!encrypted,
      secure: await this.vault.isAsyncEncryptionAvailable(),
    }
    if (!session) return result
    result.hasSession = true
    return refresh ? { ...result, ...(await this.refreshAccount(prefs.cloud, session, force || !throttle)) } : result
  }

  invalidateAccount() {
    this.accountRevision++
    this.accountCache = undefined
  }

  private refreshAccount(url: string, session: string, force: boolean): Promise<AccountSnapshot> {
    const key = url + '\n' + session
    const revision = this.accountRevision
    if (this.accountFlight?.key === key) {
      const { response, revision: startedAt } = this.accountFlight
      // A billing return or completed generation can invalidate a request already on the wire.
      return revision === startedAt ? response : response.then(() => this.refreshAccount(url, session, force))
    }
    if (!force && this.accountCache?.key === key && performance.now() < this.accountCache.expires)
      return Promise.resolve(this.accountCache.snapshot)
    if (this.accountCache?.key === key) this.accountCache = undefined
    const response = this.fetchAccount(url, session)
      .then((snapshot) => {
        if (
          this.accountFlight?.response === response &&
          revision === this.accountRevision &&
          !snapshot.accountError &&
          (!this.commercialUrl || snapshot.billing !== undefined)
        )
          this.accountCache = { key, expires: performance.now() + cooldownMs, snapshot }
        return snapshot
      })
      .finally(() => {
        if (this.accountFlight?.response === response) this.accountFlight = undefined
      })
    this.accountFlight = { key, revision, response }
    return response
  }

  private async fetchAccount(url: string, session: string): Promise<AccountSnapshot> {
    const [details, billing] = await Promise.all([
      this.fetchAccountDetails(url, session),
      this.commercialUrl ? this.fetchBilling(url) : undefined,
    ])
    return { ...details, billing }
  }

  private async fetchAccountDetails(base: string, session: string): Promise<AccountSnapshot> {
    try {
      const { url, token } = await this.openSession(base, session)
      const response = await fetch(api(url) + '/me', {
        headers: { Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
      })
      if (response.status === 401) throw new AccountError('登录已过期，请退出后重新登录。')
      if (!response.ok) throw accountFailure(response.status, '暂时无法读取积分。')
      const { user, logs } = z
        .object({ user: account, logs: z.array(creditLog).optional() })
        .parse(await response.json())
      return { account: user, logs: logs?.slice(0, 10) }
    } catch (error) {
      return {
        accountError: error instanceof AccountError ? error.message : '无法读取云端账号，请检查连接和安全存储。',
      }
    }
  }

  private async fetchBilling(url: string) {
    try {
      const response = await fetch(api(url) + '/billing/catalog', {
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
      })
      if (response.ok)
        return z.object({ products: z.array(billingProduct).max(5) }).parse(await response.json()).products
    } catch {
      // The account and its ledger remain available if the optional catalog fails.
      return undefined
    }
  }

  async billingUrl(request: BillingRequest) {
    const { cloud, session } = await this.load()
    const { url, token } = await this.openSession(cloud, session)
    const checkout = request.type === 'openCheckout'
    const response = await fetch(api(url) + '/billing/' + (checkout ? 'checkout' : 'portal'), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, ...(checkout && { 'Content-Type': 'application/json' }) },
      body: checkout ? JSON.stringify({ product: request.product }) : undefined,
    })
    if (response.status === 401) throw new AccountError('登录已过期，请退出后重新登录。')
    if (!response.ok)
      throw accountFailure(response.status, checkout ? '暂时无法打开收银台。' : '暂时无法打开订阅管理。')
    return z.object({ url: z.string().max(8192) }).parse(await response.json()).url
  }

  async authenticate(input: z.infer<typeof signIn>): Promise<Settings> {
    const { cloud: requestedUrl, action, email, password } = signIn.parse(input)
    const cloud = this.commercialUrl ?? requestedUrl
    const old = await this.load()
    if (!(await this.vault.isAsyncEncryptionAvailable())) throw new AccountError('安全存储不可用。')
    const response = await fetch(api(cloud) + '/auth/' + action, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
    if (response.status === 409) throw new AccountError('邮箱已注册，请登录。')
    if (response.status === 401) throw new AccountError('邮箱或密码错误。')
    if (!response.ok) throw accountFailure(response.status, '账号服务暂时不可用。')
    const { user, token } = z
      .object({ user: account, token: sessionData.shape.token })
      .parse(await response.json())
    const session = await this.vault.encryptStringAsync(JSON.stringify({ url: cloud, token }))
    await this.write({ ...old, cloud, session: session.toString('base64') })
    this.invalidateAccount()
    const result = await this.read(!!this.commercialUrl)
    return { ...result, account: result.account ?? user }
  }
  async logout() {
    const old = await this.load()
    await this.write({ ...old, session: undefined })
    this.invalidateAccount()
    return this.read(false)
  }
  async save({ key, clearKey, ...prefs }: Save) {
    const old = await this.load(true)
    if (this.commercialUrl) {
      await this.write(this.normalize({ ...prefs, cloud: this.commercialUrl, session: old.session }))
      return this.read(false)
    }
    key = key?.trim()
    let encrypted = old.encrypted
    if (key) {
      if (!(await this.vault.isAsyncEncryptionAvailable())) throw new Error('安全存储不可用')
      encrypted = (await this.vault.encryptStringAsync(key)).toString('base64')
    } else if (clearKey || old.base !== prefs.base || old.protocol !== prefs.protocol) encrypted = undefined
    const session = prefs.cloud && prefs.cloud === old.cloud ? old.session : undefined
    if (prefs.director === 'cloud' && !session) throw new AccountError('请先登录云端账号。')
    await this.write({ ...prefs, encrypted, session })
    if (session !== old.session) this.invalidateAccount()
    return this.read(false)
  }
  private async write(value: z.infer<typeof stored>) {
    const tmp = this.path + '.' + randomUUID()
    try {
      await writeFile(tmp, JSON.stringify(stored.parse(value)), { mode: 0o600, flag: 'wx' })
      await rename(tmp, this.path)
    } finally {
      await rm(tmp, { force: true })
    }
  }
  async connection() {
    const { director, base, protocol, encrypted, cloud, session } = await this.load()
    const env: NodeJS.ProcessEnv = {}
    if (director === 'cloud') {
      const credentials = await this.openSession(cloud, session)
      return { env, director, cloud: { ...credentials, idempotencyKey: randomUUID() } }
    }
    if (director === 'antigravity') {
      if (!encrypted || !base || !(await this.vault.isAsyncEncryptionAvailable()))
        throw new Error('请检查安全存储、密钥和地址')
      env.ANTIGRAVITY_API_KEY = (await this.vault.decryptStringAsync(Buffer.from(encrypted, 'base64'))).result
      env.ANTIGRAVITY_BASE_URL = base
      env.ANTIGRAVITY_API_PROTOCOL = protocol
    } else if (director !== 'local') {
      const prefix = director.toUpperCase()
      for (const suffix of ['_API_KEY', '_BASE_URL', '_MODEL'])
        env[prefix + suffix] = process.env[prefix + suffix]
      if (!env[prefix + '_API_KEY']) throw new Error('缺少 API Key')
    }
    return { env, director }
  }
}
