import { useEffect, useState } from 'react'
import { ArrowLeft, Check, Clapperboard, Music2 } from 'lucide-react'
import type { Options } from '../shared/contracts'
import { grades, music, perform, send, update, useProject } from './store'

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
  [50, '短片', '约 50 秒', 10],
  [120, '标准', '约 2 分钟', 25],
  [210, '长片', '约 3.5 分钟', 45],
] as const
export function Direct({ settingsOpen }: { settingsOpen: boolean }) {
  const { library, film, credits, task } = useProject()
  const [cloud, setCloud] = useState(false)
  useEffect(() => {
    if (settingsOpen || task) return
    let current = true
    void send({ type: 'settings' }).then((reply) => {
      if (!current || reply.type !== 'settings') return
      setCloud(reply.settings.director === 'cloud')
      update({ credits: reply.settings.account?.credits })
    })
    return () => {
      current = false
    }
  }, [settingsOpen, task])
  const clips = library.clips.filter((c) => c.mark !== 'exclude')
  const [gradeId, grade] = useState<Options['gradeId']>(film?.plan.gradeId ?? 'south-sun')
  const [musicTrackId, track] = useState<Options['musicTrackId']>(film?.plan.musicTrackId ?? 'shoreline')
  const [durationSec, duration] = useState<Options['durationSec']>(50)
  const [copyMode, setMode] = useState(film?.plan.copyMode ?? 'editorial')
  const [previewHook, setHook] = useState(film?.plan.previewHook ?? true)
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
  return (
    <main className="page direct">
      <div className="direct-body">
        <div className="heading">
          <div>
            <h1>电影回忆</h1>
            <p>Cinematic Memories</p>
          </div>
          <span>根据 {clips.length} 段素材自动编排</span>
        </div>
        <fieldset>
          <legend>画面色调</legend>
          <div className="looks">
            {grades.map(([id, en, cn]) => (
              <button
                key={id}
                className={'look ' + id}
                aria-pressed={gradeId === id}
                onClick={() => grade(id)}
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
              <small role="status">
                　云端 · {credits === undefined ? '请在设置中检查账号' : '剩余 ' + credits + ' 积分'}
              </small>
            )}
          </legend>
          <div className="three">
            {tiers.map(([seconds, name, length, cost]) => (
              <button
                className="tier"
                key={seconds}
                aria-pressed={seconds === durationSec}
                onClick={() => duration(seconds)}
              >
                <strong>{name}</strong>
                {length}
                <small>{cost} 积分</small>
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
        </div>
        <TitleFields card={card} onChange={setCard} />
        <fieldset>
          <legend>配乐</legend>
          <div className="flex gap-3">
            {music.map(([id, label]) => (
              <button key={id} className="track" aria-pressed={id === musicTrackId} onClick={() => track(id)}>
                <Music2 />
                {label}
              </button>
            ))}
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
          onClick={() =>
            perform({
              type: 'generate',
              options: {
                copyMode,
                previewHook,
                allowSplits,
                durationSec,
                gradeId,
                musicTrackId,
                titleCard: titleCard(card),
              },
            })
          }
        >
          <Clapperboard />
          开始制作
        </button>
      </footer>
    </main>
  )
}
