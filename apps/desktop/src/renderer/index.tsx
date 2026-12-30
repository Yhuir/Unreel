import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Check, Settings2, X } from 'lucide-react'
import { Ingest } from './Ingest'
import { Direct } from './Direct'
import { Screen } from './Screen'
import { ProgressPanel, SettingsPanel } from './Dialogs'
import { receive, update, useProject } from './store'
import './style.css'

function App() {
  const { page, task, film, library, error } = useProject()
  const [settings, show] = useState(false)
  useEffect(() => window.unreel.listen(receive), [])
  const eligible = library.clips.filter((clip) => clip.mark !== 'exclude').length >= 2
  return (
    <>
      <header className={new URLSearchParams(location.search).get('platform') === 'darwin' ? 'mac' : 'win'}>
        <div className="brand">
          <svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <path
              d="M4 4v10a10 10 0 0 0 20 0V4M10 4v10a4 4 0 0 0 8 0V4"
              stroke="currentColor"
              strokeWidth="3.5"
            />
          </svg>
          Unreel
        </div>
        <nav aria-label="制作步骤">
          {(['导入', '风格', '放映'] as const).map((name, i) => {
            const step = ([1, 2, 3] as const)[i]!
            return (
              <button
                key={name}
                aria-current={page === step ? 'step' : undefined}
                disabled={!!task || (step === 2 && !eligible) || (step === 3 && !film)}
                onClick={() => update({ page: step })}
              >
                <span>{page > step ? <Check /> : step}</span>
                {name}
              </button>
            )
          })}
        </nav>
        <button
          className="quiet"
          disabled={!!task}
          onClick={() => {
            document.querySelector('video')?.pause()
            show(true)
          }}
        >
          <Settings2 />
          设置
        </button>
      </header>
      {page === 1 ? (
        <Ingest />
      ) : page === 2 && eligible ? (
        <Direct settingsOpen={settings} />
      ) : film ? (
        <Screen key={film.url} film={film} />
      ) : (
        <Ingest />
      )}
      {settings && <SettingsPanel close={() => show(false)} />}
      {task && task !== 'pick' && <ProgressPanel />}
      {error && (
        <div role="alert" className="toast">
          {error}
          <button className="icon" aria-label="关闭错误提示" onClick={() => update({ error: undefined })}>
            <X />
          </button>
        </div>
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
