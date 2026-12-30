import { useState } from 'react'
import { ArrowLeft, Check, Clapperboard, Music2, Plus } from 'lucide-react'
import { defaultScenePreset, scenePresets } from '@unreel/core/editorial-rules'
import { cloudTiers } from '@unreel/core/cloud-tiers'
import type { ScenePreset } from '@unreel/core'
import type { Options } from '../shared/contracts'
import { grades, perform, update, useProject } from './store'

type Card = NonNullable<Options['titleCard']>
export function TitleFields({ card, onChange }: { card: Card; onChange: (next: Card) => void }) {
  return (
    <div className="title-fields">
      <label>
        片名
        <input
          maxLength={28}
          placeholder="选填，最多 28 字"
          value={card.primaryText}
          onChange={(e) => onChange({ ...card, primaryText: e.target.value })}
        />
      </label>
      <label>
        副标题 / 日期
        <input
          maxLength={36}
          placeholder="选填，最多 36 字"
          value={card.secondaryText ?? ''}
          onChange={(e) => onChange({ ...card, secondaryText: e.target.value })}
        />
      </label>
      <label>
        标题风格
        <select
          value={card.templateId}
          onChange={(e) => onChange({ ...card, templateId: e.target.value as Card['templateId'] })}
        >
          <option value="minimal-opening">极简开场</option>
          <option value="date-stamp">日期印记</option>
          <option value="ending-card">片尾落款</option>
        </select>
      </label>
    </div>
  )
}
export function titleCard(card: Card): Options['titleCard'] {
  if (card.primaryText.trim())
    return { ...card, primaryText: card.primaryText.trim(), secondaryText: card.secondaryText?.trim() }
  const secondary = card.secondaryText?.trim()
  return secondary
    ? { templateId: card.templateId, primaryText: secondary.slice(0, 28), secondaryText: secondary.slice(28) }
    : null
}
const tiers = [
  [cloudTiers.short, '短片', '约 50 秒'],
  [cloudTiers.standard, '标准', '约 2 分钟'],
  [cloudTiers.long, '长片', '约 3.5 分钟'],
] as const
export function Direct() {
  const { library, film, settings } = useProject()
  const cloud = settings?.director === 'cloud'
  const onlineAudio = !!settings && !['cloud', 'local'].includes(settings.director)
  const credits = settings?.account?.credits
  const clips = library.clips.filter((c) => c.mark !== 'exclude')
  const initialPreset = film?.plan.scenePreset ?? defaultScenePreset
  const initial = scenePresets[initialPreset]
  const [scenePreset, setScenePreset] = useState(initialPreset)
  const preset = scenePresets[scenePreset]
  const [gradeOverride, setGrade] = useState(film?.plan.gradeId !== initial.gradeId ? film?.plan.gradeId : undefined)
  const [trackOverride, setTrack] = useState(film?.plan.musicTrackId !== initial.tracks[0] ? film?.plan.musicTrackId : undefined)
  const [trackFromGrade, setTrackFromGrade] = useState(false)
  const [copyOverride, setMode] = useState(film?.plan.copyMode !== initial.copyMode ? film?.plan.copyMode : undefined)
  const [hookOverride, setHook] = useState(film?.plan.previewHook !== initial.previewHook ? film?.plan.previewHook : undefined)
  const tracks = library.tracks ?? []
  const gradeId = gradeOverride ?? preset.gradeId
  const musicTrackId = trackOverride ??
    (trackFromGrade ? tracks.find((t) => t.gradeId === gradeId)?.id : undefined) ??
    tracks.find((t) => t.id === preset.tracks[0])?.id ?? tracks[0]?.id
  const copyMode = copyOverride ?? preset.copyMode
  const previewHook = hookOverride ?? preset.previewHook
  async function importMusic() {
    const reply = await perform({ type: 'importMusic' })
    if (reply?.type === 'music') setTrack(reply.track.id)
  }
  const [durationSec, duration] = useState<Options['durationSec']>(50)
  const [captions, setCaptions] = useState(film?.plan.captions ?? true)
  const [allowSplits, setSplits] = useState(true)
  const [card, setCard] = useState<Card>(
    film?.plan.title ?? {
      primaryText: '',
      secondaryText: new Intl.DateTimeFormat('sv-SE')
        .format(new Date(clips[0]!.capturedAt))
        .replaceAll('-', ' · '),
      templateId: 'date-stamp',
    },
  )
  function generate() {
    const current = useProject.getState().settings
    if (!musicTrackId || !current) return
    if (current.director === 'cloud') {
      const { account, hasSession, accountError } = current
      if (!hasSession) return update({ accountPrompt: { message: '请登录后使用云端 AI，或切换本地离线模式继续制作。' } })
      if (account?.status === 'disabled' || accountError) return update({ accountPrompt: {} })
      if (!account) return update({ accountPrompt: { message: '请刷新余额后重试。' } })
      const tier = tiers.find(([option]) => option.durationSec === durationSec)![0]
      if (account.credits < tier.credits) return update({ accountPrompt: { requiredCredits: tier.credits } })
    }
    void perform({
      type: 'generate',
      options: {
        scenePreset,
        copyMode,
        previewHook,
        allowSplits,
        captions,
        durationSec,
        gradeId,
        musicTrackId,
        titleCard: titleCard(card),
      },
    })
  }
  return (
    <main className="page direct">
      <div className="direct-body">
        <div className="heading">
          <div>
            <h1>电影回忆</h1>
            <p>Cinematic Memories</p>
          </div>
          <span>根据 {clips.length} 项素材自动编排</span>
        </div>
        <div className="scene-presets" role="group" aria-label="剪辑场景">
          {(Object.keys(scenePresets) as ScenePreset[]).map((id) => (
            <label key={id}>
              <input
                type="radio"
                name="scene-preset"
                value={id}
                checked={scenePreset === id}
                onChange={() => {
                  setScenePreset(id)
                  setTrackFromGrade(false)
                }}
              />
              {scenePresets[id].label}
            </label>
          ))}
        </div>
        <fieldset>
          <legend>画面色调</legend>
          <div className="looks">
            {grades.map(([id, en, cn]) => (
              <button
                key={id}
                className={'look ' + id}
                aria-pressed={gradeId === id}
                onClick={() => {
                  setGrade(id)
                  setTrackFromGrade(true)
                }}
              >
                <img decoding="async" src={library.looks?.[id] ?? clips[0]!.poster} alt="" />
                <span>
                  <strong>{en}</strong>
                  {cn}
                </span>
                <i>{gradeId === id && <Check />}</i>
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>
            成片时长
            {cloud && (
              <small className="director-status" role="status">
                云端 · {credits === undefined ? '请检查云端账号' : '剩余 ' + credits + ' 积分'}
              </small>
            )}
            {settings?.commercial && !cloud && <small className="director-status">本地离线</small>}
          </legend>
          <div className="three">
            {tiers.map(([{ durationSec: seconds, credits: cost }, name, length]) => (
              <button
                className="tier"
                key={seconds}
                aria-pressed={seconds === durationSec}
                onClick={() => duration(seconds)}
              >
                <strong>{name}</strong>
                {length}
                {(!settings?.commercial || cloud) && <small>{cost} 积分</small>}
              </button>
            ))}
          </div>
        </fieldset>
        <div className="story-options">
          <fieldset>
            <legend>文案风格</legend>
            <div className="segments">
              {(
                [
                  ['minimal', '极简'],
                  ['chapters', '章节'],
                  ['editorial', '杂志叙事'],
                ] as const
              ).map(([id, label]) => (
                <button key={id} aria-pressed={copyMode === id} onClick={() => setMode(id)}>
                  {label}
                </button>
              ))}
            </div>
          </fieldset>
          <label>
            <input
              type="checkbox"
              role="switch"
              checked={previewHook}
              onChange={(e) => setHook(e.target.checked)}
            />
            开场预告
          </label>
          <label>
            <input
              type="checkbox"
              role="switch"
              checked={allowSplits}
              onChange={(e) => setSplits(e.target.checked)}
            />
            杂志拼图
          </label>
          <label>
            <input
              type="checkbox"
              role="switch"
              checked={captions}
              onChange={(e) => setCaptions(e.target.checked)}
            />
            口播字幕
          </label>
        </div>
        {onlineAudio && captions && <small role="status">检测到人声时，将音频发送至所选 API 转写。</small>}
        <TitleFields card={card} onChange={setCard} />
        <fieldset>
          <legend>配乐</legend>
          <div className="music-grid">
            {tracks.map(({ id, title, mood, bpm }) => (
              <button
                type="button"
                key={id}
                className="track"
                title={title}
                aria-pressed={id === musicTrackId}
                onClick={() => setTrack(id)}
              >
                {id === musicTrackId ? <Check /> : <Music2 />}
                <span>
                  {title}
                  <small>
                    {mood ?? '本地导入'} · {bpm} BPM
                  </small>
                </span>
              </button>
            ))}
            <button type="button" className="track import-music" onClick={importMusic}>
              <Plus />
              导入本地音乐
            </button>
          </div>
        </fieldset>
      </div>
      <footer>
        <button className="quiet" onClick={() => update({ page: 1 })}>
          <ArrowLeft />
          返回导入
        </button>
        <button
          className="primary"
          disabled={!musicTrackId || !settings}
          onClick={generate}
        >
          <Clapperboard />
          开始制作
        </button>
      </footer>
    </main>
  )
}
