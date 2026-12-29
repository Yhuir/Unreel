import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Check, LockKeyhole, X } from 'lucide-react'
import type { Preferences, Settings } from '../shared/contracts'
import { perform, send, useProject } from './store'

export function Modal({ name, close, children }: { name: string; close?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      aria-labelledby={id}
      ref={ref}
      onCancel={(event) => {
        event.preventDefault()
        close?.()
      }}
    >
      <div className="flex items-center justify-between">
        <h2 id={id}>{name}</h2>
        {close && (
          <button className="icon" aria-label="关闭" onClick={close}>
            <X />
          </button>
        )}
      </div>
      {children}
    </dialog>
  )
}
export function SettingsPanel({ close }: { close: () => void }) {
  const [initial, setInitial] = useState<Settings>()
  const [prefs, setPrefs] = useState<Preferences>()
  const [key, setKey] = useState<string>()
  const [clearKey, setClearKey] = useState(false)
  const [bytes, size] = useState<number>()
  const [warning, warn] = useState('')
  const [confirm, ask] = useState(false)
  const [busy, wait] = useState(true)
  useEffect(() => {
    void (async () => {
      const reply = await send({ type: 'settings' })
      if (reply.type === 'settings') {
        const { director, base, protocol, cloud } = reply.settings
        setInitial(reply.settings)
        setPrefs({ director, base, protocol, cloud })
      } else warn('无法读取设置。')
      const usage = await send({ type: 'size' })
      if (usage.type === 'size') size(usage.bytes)
      else warn('缓存统计不可用。')
      wait(false)
    })()
  }, [])
  const invalidate = initial?.hasKey && (prefs?.base !== initial.base || prefs?.protocol !== initial.protocol)
  return (
    <Modal name="设置" close={close}>
      {prefs && initial && (
        <form
          autoComplete="off"
          onSubmit={async (event) => {
            event.preventDefault()
            wait(true)
            const result = await send({ type: 'save', value: { ...prefs, key, clearKey } })
            wait(false)
            if (result.type === 'settings') close()
            if (result.type === 'error') warn(result.message)
          }}
        >
          {initial.damaged && (
            <p role="alert">设置文件损坏。保存将用当前配置覆盖原文件，取消可保留原文件。</p>
          )}
          <label>
            导演模式
            <select
              value={prefs.director}
              onChange={(e) => setPrefs({ ...prefs, director: e.target.value as Preferences['director'] })}
            >
              <option value="local">本地 · 离线制作</option>
              <option value="antigravity">Antigravity</option>
              <option value="openai">OpenAI</option>
              <option value="gemini">Gemini</option>
            </select>
          </label>
          {['openai', 'gemini'].includes(prefs.director) && (
            <p>从系统环境变量读取 {prefs.director.toUpperCase()}_API_KEY。</p>
          )}
          <section className="settings-part">
            <div className="flex justify-between items-center">
              <strong>Antigravity</strong>
              <span className="flex items-center gap-1">
                <LockKeyhole size={14} />
                {initial.secure ? '系统加密存储' : '安全存储不可用，无法保存密钥'}
              </span>
            </div>
            <label>
              API Key
              <input
                type="password"
                autoComplete="new-password"
                disabled={!initial.secure || clearKey}
                placeholder={
                  clearKey ? '保存后清除密钥' : initial.hasKey ? '已加密保存，留空保持不变' : '输入密钥'
                }
                value={key ?? ''}
                onChange={(e) => setKey(e.target.value.trim() || undefined)}
              />
            </label>
            {initial.hasKey && (
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setClearKey(!clearKey)
                  setKey(undefined)
                }}
              >
                {clearKey ? '撤销清除' : '清除已存密钥'}
              </button>
            )}
            {invalidate && !key && <p>更改地址或协议会移除旧密钥，请重新输入。</p>}
            <div className="flex gap-3">
              <label className="grow">
                Base URL
                <input
                  type="url"
                  value={prefs.base}
                  placeholder="https://…"
                  onChange={(e) => setPrefs({ ...prefs, base: e.target.value })}
                />
              </label>
              <label>
                Protocol
                <select
                  value={prefs.protocol}
                  onChange={(e) =>
                    setPrefs({ ...prefs, protocol: e.target.value as Preferences['protocol'] })
                  }
                >
                  <option value="openai">OpenAI</option>
                  <option value="gemini">Gemini</option>
                </select>
              </label>
            </div>
            <label>
              云端 API URL
              <input
                type="url"
                placeholder="选填"
                value={prefs.cloud}
                onChange={(e) => setPrefs({ ...prefs, cloud: e.target.value })}
              />
            </label>
          </section>
          <section className="settings-part">
            <div className="flex justify-between items-center">
              <strong>
                本地缓存　{bytes === undefined ? '计算中…' : (bytes / 1048576).toFixed(1) + ' MB'}
              </strong>
              <button
                type="button"
                className="secondary"
                disabled={busy || !bytes}
                onClick={async () => {
                  if (!confirm) {
                    ask(true)
                    return
                  }
                  wait(true)
                  await perform({ type: 'clear' })
                  if (useProject.getState().error) warn('清理失败，请稍后重试。')
                  else size(0)
                  ask(false)
                  wait(false)
                }}
              >
                {confirm ? '确认清理' : '清理缓存'}
              </button>
            </div>
            {confirm && <p>将清除所有项目的标记、预览和缩略图。原片与已导出的视频会保留。</p>}
          </section>
          <div className="actions">
            <button type="button" className="quiet" onClick={close}>
              取消
            </button>
            <button className="primary" disabled={busy}>
              保存设置
            </button>
          </div>
        </form>
      )}
      {warning && <p role="alert">{warning}</p>}
    </Modal>
  )
}
const steps = [
  ['scan', '扫描整理'],
  ['direct', '选片排表'],
  ['compile', '编译混音调色'],
  ['renderAndVerify', '渲染与质检'],
] as const
export function ProgressPanel() {
  const { task, progress } = useProject()
  const [cancelling, cancel] = useState(false)
  const sequence = task === 'generate' ? steps : steps.slice(2)
  const index = Math.max(
    0,
    sequence.findIndex(([id]) => id === progress?.step),
  )
  const percent = Math.min(100, Math.floor((100 * (index + (progress?.fraction ?? 0))) / sequence.length))
  return (
    <Modal name={task === 'generate' ? '正在制作影片' : task === 'edit' ? '正在更新预览' : '正在导出影片'}>
      <div className="percent">{percent}%</div>
      <progress max={100} value={percent} aria-label="制作进度" />
      <ol>
        {sequence.map(([id, label], i) => (
          <li key={id} aria-current={i === index ? 'step' : undefined}>
            {i < index ? <Check /> : <span>{i + 1}</span>}
            {label}
          </li>
        ))}
      </ol>
      <div className="actions">
        <button
          className="secondary"
          disabled={cancelling}
          onClick={() => {
            cancel(true)
            void send({ type: 'cancel' })
          }}
        >
          {cancelling ? '正在取消…' : '取消'}
        </button>
      </div>
    </Modal>
  )
}
