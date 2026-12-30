import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeftRight,
  Download,
  Images,
  FolderOpen,
  Maximize,
  Music2,
  Palette,
  Pause,
  Play,
  Star,
  Trash2,
  Type,
} from 'lucide-react'
import type { Change, Film } from '../shared/contracts'
import { CoverDialog, Modal } from './Dialogs'
import { TitleFields, titleCard } from './Direct'
import { connectPlayer, toggle } from './playback'
import { grades, music, perform, send, update, useProject } from './store'

export function Screen({ film }: { film: Film }) {
  const { library, exported, task } = useProject()
  const { plan, starts, url } = film
  const video = useRef<HTMLVideoElement>(null)
  const seek = useRef<HTMLInputElement>(null)
  const time = useRef<HTMLSpanElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const [panel, open] = useState<'cover' | 'title' | 'export' | 'shot' | 'alternatives'>()
  const [index, select] = useState(0)
  const [draft, write] = useState<NonNullable<typeof plan.title>>(
    plan.title ?? { primaryText: '', templateId: 'minimal-opening' },
  )
  const [withCover, setWithCover] = useState(false)
  const [paused, pause] = useState(true)
  const shot = plan.shots[index]!
  const clips = new Map(library.clips.map((clip) => [clip.id, clip]))
  const locked = clips.get(shot.clipId)?.mark === 'must_keep'
  const alternatives = shot.alternativeClipIds.filter((id) => !plan.shots.some((s) => s.clipId === id))
  useEffect(
    () =>
      connectPlayer(
        { video: video.current!, seek: seek.current!, time: time.current!, strip: strip.current! },
        starts,
      ),
    [starts],
  )
  useEffect(() => {
    if (panel || task) video.current?.pause()
  }, [panel, task])
  const close = () => open(undefined)
  function edit(change: Change) {
    close()
    void perform({ type: 'edit', change })
  }
  return (
    <main className="page screen">
      <div className="tools">
        <h1>{plan.title?.primaryText || '我的影片'}</h1>
        <button
          className="quiet"
          onClick={() => {
            write(plan.title ?? { primaryText: '', templateId: 'minimal-opening' })
            open('title')
          }}
        >
          <Type />
          改片名
        </button>
        <label>
          <Palette />
          <select
            aria-label="切换调色"
            value={plan.gradeId}
            onChange={(e) => edit({ kind: 'grade', grade: e.target.value as typeof plan.gradeId })}
          >
            {grades.map(([id, en]) => (
              <option key={id} value={id}>
                {en}
              </option>
            ))}
          </select>
        </label>
        <label>
          <Music2 />
          <select
            aria-label="切换配乐"
            value={plan.musicTrackId}
            onChange={(e) => edit({ kind: 'music', music: e.target.value as typeof plan.musicTrackId })}
          >
            {music.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button className="quiet" onClick={() => open('cover')}>
          <Images />
          3:4 封面
        </button>
        <button className="primary" onClick={() => open('export')}>
          <Download />
          导出影片
        </button>
      </div>
      <section className="theater" aria-label="影片预览">
        <video
          ref={video}
          src={url}
          playsInline
          preload="auto"
          onPlay={() => pause(false)}
          onPause={() => pause(true)}
          onError={() => update({ error: '影片暂时无法播放，请重新制作。' })}
        />
        <button
          className="surface"
          aria-label={paused ? '播放影片' : '暂停影片'}
          onClick={() => toggle(video.current!)}
        >
          {paused && <Play fill="currentColor" strokeWidth={1} />}
        </button>
      </section>
      <div className="controls">
        <button className="icon" aria-label={paused ? '播放' : '暂停'} onClick={() => toggle(video.current!)}>
          {paused ? <Play fill="currentColor" /> : <Pause fill="currentColor" />}
        </button>
        <input aria-label="播放进度" type="range" min={0} max={10000} defaultValue={0} ref={seek} />
        <span ref={time}>00:00 / 00:00</span>
        <button
          className="icon"
          aria-label="全屏"
          onClick={() =>
            video.current?.requestFullscreen().catch(() => update({ error: '无法进入全屏，请重试。' }))
          }
        >
          <Maximize />
        </button>
      </div>
      <h2 className="date">
        分镜<span>{plan.shots.length} 个镜头</span>
      </h2>
      <div className="strip" ref={strip}>
        {plan.shots.map((s, i) => {
          const clip = clips.get(s.clipId)!
          return (
            <button
              key={s.slotId}
              aria-label={'镜头 ' + (i + 1)}
              onClick={() => {
                video.current!.currentTime = starts[i]!
                select(i)
                open('shot')
              }}
            >
              <img decoding="async" src={clip.poster} alt="" />
              <span>{String(i + 1).padStart(2, '0')}</span>
              {clip.mark === 'must_keep' && <Star fill="currentColor" />}
            </button>
          )
        })}
      </div>
      {exported && (
        <div className="toast" role="status">
          影片已导出
          <button className="quiet" onClick={() => send({ type: 'reveal' })}>
            <FolderOpen />
            在文件夹中显示
          </button>
          <button aria-label="关闭提示" className="icon" onClick={() => update({ exported: false })}>
            ×
          </button>
        </div>
      )}
      {panel === 'title' && (
        <Modal name="改片名" close={close}>
          <TitleFields card={draft} onChange={write} />
          <div className="actions">
            <button className="quiet" onClick={close}>
              取消
            </button>
            <button className="primary" onClick={() => edit({ kind: 'title', title: titleCard(draft) })}>
              更新预览
            </button>
          </div>
        </Modal>
      )}
      {panel === 'cover' && <CoverDialog close={close} />}
      {panel === 'export' && (
        <Modal name="导出影片" close={close}>
          <p>MP4 · Rec.709</p>
          <label className="with-cover">
            <input type="checkbox" checked={withCover} onChange={(e) => setWithCover(e.target.checked)} />
            同时保存 3:4 封面 JPG
          </label>
          <div className="actions">
            {(['1080p', '4k'] as const).map((resolution) => (
              <button
                key={resolution}
                className={resolution === '1080p' ? 'primary' : 'secondary'}
                onClick={() => {
                  close()
                  void perform({ type: 'export', resolution, withCover })
                }}
              >
                <Download />
                {resolution === '4k' ? '4K' : resolution}
              </button>
            ))}
          </div>
        </Modal>
      )}
      {panel === 'shot' && (
        <Modal name={'镜头 ' + (index + 1)} close={close}>
          <img className="still" src={clips.get(shot.clipId)?.poster} decoding="async" alt="" />
          <div className="shot-actions">
            <button disabled={locked || !alternatives.length} onClick={() => open('alternatives')}>
              <ArrowLeftRight />
              换备选镜头
            </button>
            <button
              aria-pressed={locked}
              onClick={() => {
                close()
                void perform({ type: 'mark', id: shot.clipId, mark: locked ? 'auto' : 'must_keep' })
              }}
            >
              <Star />
              {locked ? '取消必留' : '必留锁定'}
            </button>
            <button
              disabled={locked || plan.shots.length <= 2}
              onClick={() => edit({ kind: 'remove', slot: shot.slotId })}
            >
              <Trash2 />
              删掉这段
            </button>
          </div>
          <p>
            {locked
              ? '取消必留后可替换或删除镜头。'
              : plan.shots.length <= 2
                ? '影片至少保留两个镜头。'
                : !alternatives.length
                  ? '暂无可替换的备选镜头。'
                  : ''}
          </p>
        </Modal>
      )}
      {panel === 'alternatives' && (
        <Modal name="换备选镜头" close={close}>
          <div className="grid grid-cols-2 gap-3 mt-5">
            {alternatives.map((id) => (
              <button key={id} onClick={() => edit({ kind: 'replace', slot: shot.slotId, clip: id })}>
                <img
                  className="rounded-lg"
                  decoding="async"
                  src={clips.get(id)?.poster}
                  alt={clips.get(id)?.name}
                />
              </button>
            ))}
          </div>
        </Modal>
      )}
    </main>
  )
}
