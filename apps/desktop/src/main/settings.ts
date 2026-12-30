import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { SafeStorage } from 'electron'
import { z } from 'zod'
import { account, signIn, preferences, type Save, type Settings } from '../shared/contracts.js'

type Vault = Pick<SafeStorage, 'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>
const stored = preferences.extend({ encrypted: z.string().optional(), session: z.string().optional() })
const sessionData = z.strictObject({ url: z.string(), token: z.string().min(1).max(8192) })
const api = (base: string) => base.replace(/\/$/, '') + '/v1'
export class AccountError extends Error {}
export class SettingsStore {
  constructor(
    private path: string,
    private vault: Vault,
  ) {}
  private async load(recover = false): Promise<z.infer<typeof stored> & { damaged?: true }> {
    try {
      return stored.parse(JSON.parse(await readFile(this.path, 'utf8')))
    } catch (error) {
      const defaults = { director: 'local', base: '', cloud: '', protocol: 'openai' } as const
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults
      if (recover && (error instanceof SyntaxError || error instanceof z.ZodError))
        return { ...defaults, damaged: true }
      throw error
    }
  }
  private async openSession(url: string, session?: string) {
    if (!session || !(await this.vault.isAsyncEncryptionAvailable()))
      throw new AccountError('请在设置中登录云端账号。')
    const decrypted = await this.vault.decryptStringAsync(Buffer.from(session, 'base64'))
    const data = sessionData.parse(JSON.parse(decrypted.result))
    if (data.url !== url) throw new AccountError('云端地址已变更，请重新登录。')
    return data
  }
  async read(refresh = true): Promise<Settings> {
    const { encrypted, session, ...prefs } = await this.load(true)
    const result: Settings = {
      ...prefs,
      hasKey: !!encrypted,
      secure: await this.vault.isAsyncEncryptionAvailable(),
    }
    if (!session) return result
    result.hasSession = true
    if (!refresh) return result
    try {
      const { url, token } = await this.openSession(prefs.cloud, session)
      const response = await fetch(api(url) + '/me', {
        headers: { Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
      })
      if (response.status === 401) throw new AccountError('登录已过期，请退出后重新登录。')
      if (!response.ok) throw new AccountError('暂时无法读取积分。')
      result.account = z.object({ user: account }).parse(await response.json()).user
    } catch (error) {
      result.accountError =
        error instanceof AccountError ? error.message : '无法读取云端账号，请检查连接和安全存储。'
    }
    return result
  }
  async authenticate(input: z.infer<typeof signIn>): Promise<Settings> {
    const { cloud, action, email, password } = signIn.parse(input)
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
    if (!response.ok) throw new AccountError('账号服务暂时不可用。')
    const { user, token } = z
      .object({ user: account, token: sessionData.shape.token })
      .parse(await response.json())
    const session = await this.vault.encryptStringAsync(JSON.stringify({ url: cloud, token }))
    await this.write({ ...old, cloud, session: session.toString('base64') })
    return { ...(await this.read(false)), account: user }
  }
  async logout() {
    const old = await this.load()
    await this.write({ ...old, session: undefined })
    return this.read(false)
  }
  async save({ key, clearKey, ...prefs }: Save) {
    const old = await this.load(true)
    key = key?.trim()
    let encrypted = old.encrypted
    if (key) {
      if (!(await this.vault.isAsyncEncryptionAvailable())) throw new Error('安全存储不可用')
      encrypted = (await this.vault.encryptStringAsync(key)).toString('base64')
    } else if (clearKey || old.base !== prefs.base || old.protocol !== prefs.protocol) encrypted = undefined
    const session = prefs.cloud && prefs.cloud === old.cloud ? old.session : undefined
    if (prefs.director === 'cloud' && !session) throw new AccountError('请先登录云端账号。')
    await this.write({ ...prefs, encrypted, session })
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
