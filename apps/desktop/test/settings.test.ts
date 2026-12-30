import { afterAll, it, expect } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsStore } from '../src/main/settings'
const dir = await mkdtemp(join(tmpdir(), 'vault-'))
afterAll(() => rm(dir, { recursive: true, force: true }))
const path = join(dir, 'prefs.json')
const vault = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (value: string) => Buffer.from(value.split('').reverse().join('')),
  decryptStringAsync: async (value: Buffer) => ({
    result: value.toString().split('').reverse().join(''),
    shouldReEncrypt: false,
  }),
}
const prefs = {
  director: 'antigravity' as const,
  base: 'https://example.com/v1',
  protocol: 'gemini' as const,
  cloud: '',
}
it('persists only OS ciphertext, hides secrets and clears them on endpoint change', async () => {
  const s = new SettingsStore(path, vault)
  expect(await s.read()).toMatchObject({ hasKey: false, director: 'local' })
  const key = 'private-test-value'
  expect(await s.save({ ...prefs, key })).toEqual({ ...prefs, commercial: false, hasKey: true, secure: true })
  expect(await readFile(path, 'utf8')).not.toContain(key)
  await s.save(prefs)
  expect((await s.connection()).env).toMatchObject({
    ANTIGRAVITY_API_KEY: key,
    ANTIGRAVITY_API_PROTOCOL: 'gemini',
  })
  await s.save({ ...prefs, base: 'https://other.example' })
  expect((await s.read()).hasKey).toBe(false)
  await expect(s.connection()).rejects.toThrow()
})
it('fails closed if the keychain is unavailable', async () => {
  const s = new SettingsStore(join(dir, 'blocked'), {
    ...vault,
    isAsyncEncryptionAvailable: async () => false,
  })
  await expect(s.save({ ...prefs, key: 'no' })).rejects.toThrow('安全存储')
  expect(await s.read()).toMatchObject({ secure: false, hasKey: false })
})
it.each(['{bad json', '{"director":"unknown"}'])(
  'recovers damaged settings only on save (%s)',
  async (raw) => {
    const file = join(dir, 'corrupt')
    await writeFile(file, raw)
    const settings = new SettingsStore(file, vault)
    expect(await settings.read()).toMatchObject({ director: 'local', damaged: true, hasKey: false })
    expect(await readFile(file, 'utf8')).toBe(raw)
    await expect(settings.connection()).rejects.toThrow()
    expect(await settings.save({ ...prefs, key: 'secret' })).toEqual({
      ...prefs,
      commercial: false,
      secure: true,
      hasKey: true,
    })
    await settings.save({ ...prefs, key: '   ' })
    expect((await settings.connection()).env.ANTIGRAVITY_API_KEY).toBe('secret')
    await settings.save({ ...prefs, clearKey: true })
    expect((await settings.read()).hasKey).toBe(false)
  },
)

it('refuses to reuse a cloud session if the saved address is tampered with', async () => {
  const file = join(dir, 'binding')
  const store = new SettingsStore(file, vault)
  const url = 'https://gateway.example'
  const session = await vault.encryptStringAsync(JSON.stringify({ url, token: 'private-token' }))
  await writeFile(
    file,
    JSON.stringify({
      ...prefs,
      director: 'cloud',
      cloud: 'https://other.example',
      session: session.toString('base64'),
    }),
  )
  await expect(store.connection()).rejects.toThrow('地址')
  const settings = await store.read()
  expect(settings.accountError).toContain('地址')
  expect(JSON.stringify(settings)).not.toContain('private-token')
  await store.logout()
  await expect(store.connection()).rejects.toThrow('登录')
})
