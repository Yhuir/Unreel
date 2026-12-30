import { execFileSync } from 'node:child_process'

// Pass runtime paths to native tools without forwarding provider credentials.
export function runtimeEnvironment(overrides: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {}
  for (const name of [
    'PATH',
    'HOME',
    'TEMP',
    'TMP',
    'TMPDIR',
    'USERPROFILE',
    'SystemRoot',
    'PATHEXT',
    'ComSpec',
    'WINDIR',
    'SystemDrive',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramData',
    'HOMEDRIVE',
    'HOMEPATH',
    'LOCALAPPDATA',
    'APPDATA',
  ]) {
    const value = overrides[name] ?? process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

export function terminateTree(pid: number) {
  if (process.platform === 'win32') {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  // Playwright can start a separate process group. Kill these groups first,
  // then the worker's, without signalling the invoking app.
  const groups = new Set<number>()
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8' }).trim().split('\n')
    const children = new Map<number, number[]>()
    for (const row of rows) {
      const [id, parent, group] = row.trim().split(/\s+/).map(Number)
      if (!id || !parent || !group) continue
      const list = children.get(parent) ?? []
      list.push(id)
      children.set(parent, list)
      if (id === group) groups.add(id)
    }
    const descendants = [pid]
    for (const parent of descendants) descendants.push(...(children.get(parent) ?? []))
    for (const id of descendants.reverse()) if (id !== pid && groups.has(id)) killGroup(id)
  } finally {
    killGroup(pid)
  }
}
function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}
