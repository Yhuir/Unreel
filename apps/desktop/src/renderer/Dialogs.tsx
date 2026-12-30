import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { CoverSpec } from '@unreel/core'
import { Check, Download, LockKeyhole, X } from 'lucide-react'
import type { Film, Change, Command, Preferences, Settings } from '../shared/contracts'
import { TitleFields, titleCard } from './Direct'
import { clock, perform, send, useProject } from './store'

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
  const [register, setRegister] = useState(false)
  const formId = useId()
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
  async function changeAccount(request: Extract<Command, { type: 'auth' | 'logout' }>) {
    wait(true)
    warn('')
    const reply = await send(request)
    if (reply.type === 'settings') {
      setInitial(reply.settings)
      if (request.type === 'auth')
        setPrefs((current) => current && { ...current, cloud: reply.settings.cloud })
    } else if (reply.type === 'error') warn(reply.message)
    wait(false)
  }
  const signedIn = initial?.hasSession && initial.cloud === prefs?.cloud
  const invalidate = initial?.hasKey && (prefs?.base !== initial.base || prefs?.protocol !== initial.protocol)
  return (
    <Modal name="设置" close={busy && initial ? undefined : close}>
      {prefs && initial && (
        <div className="settings-content">
          <form
            id={formId}
            aria-label="制作设置"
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
                {(prefs.cloud || prefs.director === 'cloud') && <option value="cloud">云端账号</option>}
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
                  disabled={busy}
                  value={prefs.cloud}
                  onChange={(e) => setPrefs({ ...prefs, cloud: e.target.value })}
                />
              </label>
            </section>
          </form>
          {prefs.cloud &&
            (signedIn ? (
              <div className="flex items-center justify-between gap-3">
                <p role="status" className="break-all">
                  {initial.account
                    ? initial.account.email + ' · 剩余 ' + initial.account.credits + ' 积分'
                    : initial.accountError}
                </p>
                <button
                  type="button"
                  className="quiet shrink-0"
                  disabled={busy}
                  onClick={() => changeAccount({ type: 'logout' })}
                >
                  退出
                </button>
              </div>
            ) : (
              <form
                key={prefs.cloud}
                aria-label="云端账号"
                method="post"
                onSubmit={(event) => {
                  event.preventDefault()
                  const data = new FormData(event.currentTarget)
                  void changeAccount({
                    type: 'auth',
                    action: register ? 'register' : 'login',
                    cloud: prefs.cloud,
                    email: String(data.get('email')),
                    password: String(data.get('password')),
                  })
                }}
              >
                <div className="flex gap-3">
                  <label className="min-w-0 grow" htmlFor={formId + '-email'}>
                    邮箱
                    <input
                      id={formId + '-email'}
                      type="email"
                      name="email"
                      autoComplete="username"
                      required
                      maxLength={254}
                      disabled={busy}
                      spellCheck={false}
                    />
                  </label>
                  <label className="min-w-0 grow" htmlFor={formId + '-password'}>
                    密码 · 至少 8 位
                    <input
                      id={formId + '-password'}
                      type="password"
                      name="password"
                      autoComplete={register ? 'new-password' : 'current-password'}
                      required
                      minLength={8}
                      maxLength={128}
                      disabled={busy}
                    />
                  </label>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span>登录或注册后即保存云端地址</span>
                  <button
                    className="quiet"
                    type="button"
                    disabled={busy}
                    onClick={() => setRegister(!register)}
                  >
                    {register ? '去登录' : '去注册'}
                  </button>
                  <button className="secondary" type="submit" disabled={busy || !initial.secure}>
                    {register ? '注册' : '登录'}
                  </button>
                </div>
              </form>
            ))}
          {initial.hasSession && prefs.cloud !== initial.cloud && <p>变更云端地址将退出原账号。</p>}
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
            <button type="button" className="quiet" disabled={busy} onClick={close}>
              取消
            </button>
            <button form={formId} type="submit" className="primary" disabled={busy}>
              保存设置
            </button>
          </div>
        </div>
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
  if (task === 'importMusic')
    return (
      <Modal name="正在分析配乐">
        <p role="status">正在本地识别节拍和乐段…</p>
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={cancelling}
            onClick={() => {
              cancel(true)
              void send({ type: 'cancel' })
            }}
          >
            取消
          </button>
        </div>
      </Modal>
    )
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

export function CoverDialog({ close }: { close: () => void }) {
  const clips = useProject((s) => s.library.clips).filter((c) => c.mark !== 'exclude')
  const [draft, setDraft] = useState<CoverSpec>()
  const [row, setRow] = useState(0)
  const [url, setUrl] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [rendered, setRendered] = useState<CoverSpec | undefined | null>(null)
  // Coalesce edits while a seek is in flight. Only schedule the latest draft.
  useEffect(
    () => () => {
      void send({ type: 'coverClose' })
    },
    [],
  )
  useEffect(() => {
    if (busy || saving || rendered === draft) return
    const timer = setTimeout(
      async () => {
        setBusy(true)
        setStatus('')
        const reply = await send({ type: 'coverPreview', spec: draft })
        if (reply.type === 'cover') {
          setRendered(draft ?? reply.spec)
          setDraft((value) => value ?? reply.spec)
          setUrl(reply.url)
        } else {
          setRendered(draft)
          setUrl('')
          setStatus(reply.type === 'error' ? reply.message : '未能生成封面。')
        }
        setBusy(false)
      },
      draft ? 140 : 0,
    )
    return () => clearTimeout(timer)
  }, [busy, saving, draft, rendered])
  async function save() {
    if (!draft || saving || busy || rendered !== draft) return
    setSaving(true)
    const reply = await send({ type: 'coverExport', spec: draft })
    setStatus(reply.type === 'ok' ? '已保存 JPG 封面' : reply.type === 'error' ? reply.message : '')
    setSaving(false)
  }
  const selected = draft?.frames[row]
  return (
    <Modal name="3:4 封面" close={saving ? undefined : close}>
      <div className="cover-editor">
        <div className="cover-picture" aria-busy={busy}>
          {url ? <img alt="三拼封面预览" src={url} /> : <span>{status || '正在挑选画面…'}</span>}
        </div>
        {draft && (
          <fieldset className="cover-controls" disabled={saving} aria-busy={saving}>
            <fieldset>
              <legend>选择画面</legend>
              <div className="cover-tabs">
                {['上格', '中格', '下格'].map((label, i) => (
                  <button key={label} aria-pressed={row === i} onClick={() => setRow(i)}>
                    {label}
                  </button>
                ))}
              </div>
              <div className="cover-clips">
                {clips.map((clip) => (
                  <button
                    key={clip.id}
                    aria-pressed={selected?.clipId === clip.id}
                    title={
                      clip.kind !== 'photo' && selected?.clipId === clip.id
                        ? '再点一次切换取帧位置'
                        : clip.name
                    }
                    onClick={() => {
                      if (clip.kind === 'photo' && selected?.clipId === clip.id) return
                      const frames = structuredClone(draft.frames)
                      const fraction =
                        selected?.clipId !== clip.id
                          ? 0.5
                          : selected.atSec / clip.duration < 0.35
                            ? 0.5
                            : selected.atSec / clip.duration < 0.65
                              ? 0.8
                              : 0.2
                      frames[row] = {
                        clipId: clip.id,
                        atSec: clip.kind === 'photo' ? 0 : clip.duration * fraction,
                      }
                      setDraft({ ...draft, frames })
                    }}
                  >
                    <img loading="lazy" src={clip.poster} alt={clip.name} />
                  </button>
                ))}
              </div>
            </fieldset>
            <label>
              封面标题
              <input
                maxLength={48}
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              />
            </label>
            <label>
              副标题
              <input
                placeholder="选填"
                maxLength={64}
                value={draft.subtitle ?? ''}
                onChange={(e) => setDraft({ ...draft, subtitle: e.target.value })}
              />
            </label>
            <fieldset>
              <legend>版式</legend>
              <div className="cover-tabs">
                {(['editorial-center', 'handwritten-asym'] as const).map((layout) => (
                  <button
                    key={layout}
                    aria-pressed={layout === draft.layout}
                    onClick={() => setDraft({ ...draft, layout })}
                  >
                    {layout === 'editorial-center' ? '经典居中' : '手写非对称'}
                  </button>
                ))}
              </div>
            </fieldset>
            <div role="status">{busy ? '正在更新预览…' : status}</div>
            <button
              className="primary"
              disabled={!url || busy || saving || rendered !== draft}
              onClick={() => void save()}
            >
              <Download />
              {saving ? '正在保存…' : '导出封面 JPG'}
            </button>
          </fieldset>
        )}
      </div>
    </Modal>
  )
}

export function CopyDialog({
  film,
  close,
  apply,
}: {
  film: Film
  close: () => void
  apply: (change: Change) => void
}) {
  const prefix = useId()
  const { plan, starts } = film
  const [missingTitle, setMissingTitle] = useState<number>()
  const { library } = useProject()
  const [title, write] = useState<NonNullable<typeof plan.title>>(
    plan.title ?? { primaryText: '', templateId: 'minimal-opening' },
  )
  const posters = new Map(library.clips.map((clip) => [clip.id, clip.poster]))
  return (
    <Modal name="编辑文案" close={close}>
      <form
        className="copy-editor"
        onSubmit={(event) => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          const field = (key: string) => String(data.get(key) ?? '').trim()
          const missing = plan.shots.findIndex(
            (_, i) => !field('chapter' + i) && Boolean(field('number' + i) || field('secondary' + i)),
          )
          if (missing !== -1) {
            setMissingTitle(missing)
            const input = event.currentTarget.elements.namedItem('chapter' + missing)
            if (input instanceof HTMLInputElement) input.focus()
            return
          }
          apply({
            kind: 'copy',
            title: titleCard(title),
            shots: plan.shots.map(({ slotId, note }, i) => {
              const primary = field('chapter' + i)
              const text = field('note' + i)
              return {
                slotId,
                chapterTitle: primary
                  ? {
                      primary,
                      secondary: field('secondary' + i) || undefined,
                      number: field('number' + i) || undefined,
                    }
                  : undefined,
                note: text ? { text, style: note?.style } : undefined,
              }
            }),
          })
        }}
      >
        <TitleFields card={title} onChange={write} />
        <div className="copy-list">
          {plan.shots.map(({ slotId, clipId, chapterTitle, note }, i) => (
            <fieldset
              key={slotId}
              onInput={() => {
                if (missingTitle === i) setMissingTitle(undefined)
              }}
            >
              <legend className="sr-only">镜头 {i + 1}</legend>
              <div className="copy-row">
                <div>
                  <img src={posters.get(clipId)} alt="" />
                  <span>
                    {String(i + 1).padStart(2, '0')} · {clock(starts[i]!)}
                  </span>
                </div>
                <label htmlFor={prefix + 'number' + i}>
                  章号
                  <input
                    id={prefix + 'number' + i}
                    name={'number' + i}
                    maxLength={12}
                    defaultValue={chapterTitle?.number}
                    placeholder="—"
                  />
                </label>
                <label htmlFor={prefix + 'chapter' + i}>
                  章节标题
                  <input
                    id={prefix + 'chapter' + i}
                    name={'chapter' + i}
                    aria-invalid={missingTitle === i}
                    aria-describedby={missingTitle === i ? prefix + 'error' + i : undefined}
                    maxLength={28}
                    defaultValue={chapterTitle?.primary}
                    placeholder="选填"
                  />
                </label>
                <label htmlFor={prefix + 'secondary' + i}>
                  章节副标题
                  <input
                    id={prefix + 'secondary' + i}
                    name={'secondary' + i}
                    maxLength={36}
                    defaultValue={chapterTitle?.secondary}
                    placeholder="选填"
                  />
                </label>
                <label htmlFor={prefix + 'note' + i}>
                  短句注记
                  <input
                    id={prefix + 'note' + i}
                    name={'note' + i}
                    maxLength={36}
                    defaultValue={note?.text}
                    placeholder="留下一句话"
                  />
                </label>
              </div>
              {missingTitle === i && (
                <p id={prefix + 'error' + i} className="copy-error" role="alert">
                  镜头 {i + 1} 已填写章号或章节副标题，请填写章节标题，或清空这两项。
                </p>
              )}
            </fieldset>
          ))}
        </div>
        <div className="actions">
          <button type="button" className="quiet" onClick={close}>
            取消
          </button>
          <button className="primary" type="submit">
            应用文案
          </button>
        </div>
      </form>
    </Modal>
  )
}
