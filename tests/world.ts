// The machine beneath the plugin, for tests that run a whole session: a disk in
// memory, a clock the test moves, a store, and a quiet session in a project.

import { mock } from 'claude-code/testing'
import type { On } from 'claude-code'

export const NOW = Date.parse('2026-11-18T12:00:00Z')
export const HOME = '/home/me'
export const ROOT = '/work/shop'

export const COMMAND = { origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } } as const

/** Hooks the world in beneath the plugin. `files` is the disk, by full path. */
export function world(on: On, files: Map<string, string>, root = ROOT) {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  mock.env(on, { HOME, HOSTNAME: 'desk' })
  const toasts: string[] = []
  const ran: string[] = []
  const bytes = (path: string) => new TextEncoder().encode(files.get(path) ?? '')
  on('fs.list', (_, e) => {
    const names = new Map<string, 'file' | 'dir'>()
    for (const path of files.keys()) {
      if (!path.startsWith(`${e.path}/`)) continue
      const [name = '', ...deeper] = path.slice(e.path.length + 1).split('/')
      names.set(name, deeper.length ? 'dir' : 'file')
    }
    if (names.size === 0) throw new Error('fs.list failed: ENOENT')

    return {
      value: [...names].map(([name, kind]) => ({
        name,
        kind,
        size: kind === 'file' ? bytes(`${e.path}/${name}`).length : 0,
        mtimeMs: kind === 'file' ? NOW : 0,
        isLink: false,
      })),
    }
  })
  on('fs.read', (_, e) => {
    if (!files.has(e.path)) throw new Error('fs.read failed: ENOENT')
    const all = bytes(e.path)

    return { value: new TextDecoder().decode(all.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? all.length))) }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)

    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    files.delete(e.path)

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: [...files.keys()].some(path => path === e.path || path.startsWith(`${e.path}/`)) }))
  on('process.run', (_, e) => {
    ran.push(e.argv.join(' '))
    const [bin = '', name = ''] = e.argv
    const said = (exitCode: number, stdout: string, stderr = '') => ({
      value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
    })
    if (bin === 'which' && (name === 'node' || name === 'git')) return said(0, `/usr/bin/${name}\n`)
    if (bin === 'node' && name === '--version') return said(0, 'v22.1.0\n')

    return said(1, '', 'not found')
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: root }))
  on('session.cwd', () => ({ value: root }))
  on('session.surface', () => ({ value: 'desktop' as const }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'linux' as const } }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('tool.call', () => ({ result: {} }))
  on('ui.open', () => ({ value: { isPlaced: true as const } }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })

  return { clock, toasts, ran }
}

export const disk = (project: Record<string, string>, root = ROOT) =>
  new Map(Object.entries(project).map(([path, text]) => [`${root}/${path}`, text]))
