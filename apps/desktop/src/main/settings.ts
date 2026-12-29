import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { preferences, type Save, type Settings } from '../shared/contracts'

type Vault = Pick<
  Electron.SafeStorage,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'
>
const stored = preferences.extend({ encrypted: z.string().optional() })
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
  async read(): Promise<Settings> {
    const { encrypted, ...prefs } = await this.load(true)
    return { ...prefs, hasKey: !!encrypted, secure: await this.vault.isAsyncEncryptionAvailable() }
  }
  async save({ key, clearKey, ...prefs }: Save) {
    const old = await this.load(true)
    key = key?.trim()
    let encrypted = old.encrypted
    if (key) {
      if (!(await this.vault.isAsyncEncryptionAvailable())) throw new Error('安全存储不可用')
      encrypted = (await this.vault.encryptStringAsync(key)).toString('base64')
    } else if (clearKey || old.base !== prefs.base || old.protocol !== prefs.protocol) encrypted = undefined
    const tmp = this.path + '.' + randomUUID()
    try {
      await writeFile(tmp, JSON.stringify(stored.parse({ ...prefs, encrypted })), { mode: 0o600, flag: 'wx' })
      await rename(tmp, this.path)
    } finally {
      await rm(tmp, { force: true })
    }
    return this.read()
  }
  async connection() {
    const { director, base, protocol, encrypted } = await this.load()
    const env: NodeJS.ProcessEnv = {}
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
