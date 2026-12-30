import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowRight, Files, FolderOpen, Film, Star, X, FolderInput } from 'lucide-react'
import type { Clip } from '../shared/contracts'
import { clock, perform, send, update, useProject } from './store'

function Thumb({ clip, disabled }: { clip: Clip; disabled: boolean }) {
  return (
    <article className={'thumb ' + clip.mark} title={clip.name}>
      <img draggable={false} decoding="async" alt={clip.name} src={clip.poster} />
      <span className="duration">{clip.kind === 'photo' ? '照片' : clock(clip.duration)}</span>
      <div className="marks">
        {(['must_keep', 'exclude'] as const).map((mark, i) => {
          const active = clip.mark === mark
          const label = i ? '排除' : '必留'
          return (
            <button
              key={mark}
              aria-label={label + ' ' + clip.name}
              title={active ? '取消' + label : label}
              disabled={disabled}
              aria-pressed={active}
              onClick={() => perform({ type: 'mark', id: clip.id, mark: active ? 'auto' : mark })}
            >
              {i ? <X /> : <Star fill={active ? 'currentColor' : 'none'} />}
            </button>
          )
        })}
      </div>
    </article>
  )
}
type Row = { date: string; count: number } | { clips: Clip[] }
const formatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long' })
function Grid({ clips, reading }: { clips: Clip[]; reading: boolean }) {
  const scroll = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(1200)
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width)
    })
    observer.observe(scroll.current!)
    return () => observer.disconnect()
  }, [])
  const columns = Math.max(3, Math.floor(width / 205))
  const rows = useMemo(() => {
    const groups = Map.groupBy(clips, (c) => formatter.format(new Date(c.capturedAt)))
    const rows: Row[] = []
    for (const [date, group] of groups) {
      rows.push({ date, count: group.length })
      for (let i = 0; i < group.length; i += columns) rows.push({ clips: group.slice(i, i + columns) })
    }
    return rows
  }, [clips, columns])
  const height = (((width - (columns - 1) * 16) / columns) * 9) / 16 + 16
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    estimateSize: (i) => ('date' in rows[i]! ? 54 : height),
    overscan: 2,
  })
  useEffect(() => virtual.measure(), [height, virtual, rows])
  return (
    <div className="grid-scroll" ref={scroll} tabIndex={0} aria-label="按拍摄日期分组的素材">
      <div className="relative" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map((item) => {
          const row = rows[item.index]!
          return (
            <div
              className="absolute top-0 w-full"
              key={item.key}
              style={{ transform: `translateY(${item.start}px)` }}
            >
              {'date' in row ? (
                <h2 className="date">
                  {row.date}
                  <span>{row.count} 项素材</span>
                </h2>
              ) : (
                <div
                  className="grid gap-4"
                  style={{ gridTemplateColumns: `repeat(${columns},minmax(0,1fr))` }}
                >
                  {row.clips.map((c) => (
                    <Thumb key={c.id} clip={c} disabled={reading} />
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
export function Ingest() {
  const { library, pending, task, count } = useProject()
  const [over, setOver] = useState(false)
  const reading = task === 'pick'
  const clips = reading ? pending : library.clips
  const total = clips.filter((c) => c.mark !== 'exclude').length
  const keep = clips.filter((c) => c.mark === 'must_keep').length
  const pick = (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        className={clips.length ? 'secondary' : 'primary'}
        onClick={() => perform({ type: 'pick' })}
      >
        <FolderOpen aria-hidden="true" />
        {clips.length ? '更换文件夹' : '选择文件夹 / 移动硬盘'}
      </button>
      <button type="button" className="secondary" onClick={() => perform({ type: 'pick', mode: 'files' })}>
        <Files aria-hidden="true" />
        选择文件
      </button>
    </div>
  )
  return (
    <main
      className={'page ingest' + (over ? ' over' : '')}
      onDragOver={(e) => {
        e.preventDefault()
        setOver(e.dataTransfer.types.includes('Files'))
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        if (!reading && e.dataTransfer.files.length)
          void perform({ type: 'pick' }, Array.from(e.dataTransfer.files))
      }}
    >
      {clips.length > 0 ? (
        <>
          <div className="heading">
            <div>
              <h1>导入素材</h1>
              <p>
                {reading
                  ? `正在整理 · ${clips.length} / ${count}`
                  : library.name + '  ·  ' + clips.length + ' 项素材'}
                {!reading && library.skipped > 0 && `  ·  已跳过 ${library.skipped} 个无法读取的文件`}
              </p>
            </div>
            {reading ? (
              <button className="secondary" onClick={() => send({ type: 'cancel' })}>
                取消
              </button>
            ) : (
              pick
            )}
          </div>
          <Grid clips={clips} reading={reading} />
          <footer>
            <div className="flex items-center gap-5">
              <span className="flex items-center gap-2">
                <Film />
                {total} 项可用
              </span>
              <span className="flex items-center gap-2">
                <Star className="gold" />
                {keep} 项必留
              </span>
              <span>已排除 {clips.length - total} 项</span>
            </div>
            <button className="primary" disabled={reading || total < 2} onClick={() => update({ page: 2 })}>
              继续 · 选择风格
              <ArrowRight />
            </button>
          </footer>
        </>
      ) : (
        <div className="dropzone">
          <FolderInput size={44} strokeWidth={1.25} className="gold" />
          <h1>{reading ? '正在整理素材…' : '拖入照片、视频或文件夹'}</h1>
          <p>
            {library.skipped
              ? `已跳过 ${library.skipped} 个无法读取的文件`
              : library.name && !reading
                ? '没有找到可用素材，请重新选择。'
                : '支持混合导入照片和视频，原片保留在原处。'}
          </p>
          {reading ? (
            <button className="secondary" onClick={() => send({ type: 'cancel' })}>
              取消
            </button>
          ) : (
            pick
          )}
        </div>
      )}
      {over && <div className="drop-mask">松开以导入新素材</div>}
    </main>
  )
}
