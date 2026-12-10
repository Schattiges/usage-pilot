import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import type { DeviceDoc } from '../types'
import { fitPart, nextDoc } from '../hooks/sync'

const NOW = Date.parse('2026-11-18T12:00:00Z')
const HOUR = 3_600_000
const H = Math.floor(NOW / HOUR)
const HOME = '/home/me'
const TRANSCRIPT = `${HOME}/.claude/projects/-work-app/s1.jsonl`
const DRIVE = `${HOME}/Drive/usage-pilot`

const reply = (id: string, t: number, out: number) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(t).toISOString(),
    requestId: `req_${id}`,
    sessionId: 's1',
    cwd: '/work/app',
    message: {
      id: `msg_${id}`,
      model: 'claude-opus-5-5',
      // $4 in, $20 out, $0.20 read per MTok: 250k out is $5.00.
      usage: { input_tokens: 0, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  })

/** What the laptop published an hour ago: $2 today. */
const LAPTOP: DeviceDoc = nextDoc(
  undefined,
  { id: 'laptop', name: 'Laptop', kind: 'device', os: 'macOS' },
  'laptop',
  fitPart({ models: ['claude-opus-5-5'], rows: [[H - 1, 0, 3, 0, 100_000, 0, 0, 0, 2_000_000]] }, NOW),
  NOW - HOUR,
  '1.0.0',
)

const pane = {
  plugin: 'usage-pilot',
  component: 'Pane',
  requestId: 'usage-pilot-stats',
  props: {
    title: 'Token stats',
    isFocused: false,
    bodyColumns: 120,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'usage-pilot',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 140, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

const COMMAND = { origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } } as const

/** The machine beneath the plugin: a disk in memory, a clock the test moves, and a quiet session. */
function world(
  on: On,
  files: Map<string, string>,
  env: Record<string, string> = {},
  // A store the test can write to as another session would; and whether the app places panes.
  options: { store?: Map<string, unknown>; isPlaced?: boolean; usage?: () => { tokens: number; weekly: number; resetsAt: number } } = {},
) {
  const clock = mock.clock(on, { now: NOW })
  const kept = options.store
  if (kept) {
    on('store.get', (_, e) => ({ value: kept.get(e.key) }))
    on('store.set', (_, e) => {
      kept.set(e.key, JSON.parse(JSON.stringify(e.value)))

      return { value: undefined }
    })
  } else {
    mock.store(on)
  }
  mock.env(on, { HOME, HOSTNAME: 'desk', ...env })
  const toasts: string[] = []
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
  on('fs.exists', (_, e) => ({ value: [...files.keys()].some(path => path === e.path || path.startsWith(`${e.path}/`)) }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.surface', () => ({ value: 'desktop' as const }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'linux' as const } }))
  on('session.usage', () => {
    const u = options.usage?.()

    return {
      value: {
        startedAt: NOW,
        context: u ? { window: 1_000_000, tokens: u.tokens, percent: Math.round(u.tokens / 10_000) } : { window: 1_000_000 },
        rateLimits: u
          ? [{ kind: 'seven_day', percentUsed: u.weekly, resetsAt: new Date(u.resetsAt).toISOString() }]
          : [{ kind: 'five_hour', percentUsed: 40, resetsAt: new Date(NOW + 2 * HOUR).toISOString() }],
      },
    }
  })
  on('ui.open', () =>
    options.isPlaced === false
      ? { value: { isPlaced: false as const, reason: 'no surface draws panes' } }
      : { value: { isPlaced: true as const } },
  )
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })

  return { clock, toasts }
}

test(
  'a session shows what each device used, and publishes its own',
  { options: { syncFolder: '~/Drive/usage-pilot', deviceName: 'Desk', dailyBudgetUsd: 6 } },
  async ($, on) => {
    const files = new Map([
      [TRANSCRIPT, [reply('a', NOW - HOUR, 200_000), reply('b', NOW - HOUR / 2, 50_000), ''].join('\n')],
      [`${DRIVE}/usage-pilot-laptop.json`, JSON.stringify(LAPTOP)],
    ])
    const { clock, toasts } = world(on, files)

    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
    // The first scan runs a moment after the start, and the first sync right behind it.
    await clock.advance(3_500)
    await clock.advance(100)

    // This device's file is in the folder now, beside the laptop's, and names no project.
    const mine = [...files.keys()].filter(path => path.startsWith(DRIVE) && !path.includes('laptop'))
    expect(mine.length).toBe(1)
    const doc = JSON.parse(files.get(mine[0] ?? '') ?? '{}') as DeviceDoc
    expect(doc.name).toBe('Desk')
    expect(JSON.stringify(doc).includes('app')).toBe(true) // the "app" version field only
    expect(JSON.stringify(doc).includes('work')).toBe(false)

    const answer = await $.command.run({ ...COMMAND, command: 'devices', args: '' })
    expect('text' in answer ? answer.text : '').toBe(
      '2 devices today: Desk (this) $5.00 · Laptop $2.00 · all $7.00 (30 days $7.00).',
    )
    await clock.advance(10)

    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...pane, surface })
      const table = await ui.find({ type: 'Markdown', text: /All devices/ })
      expect(table?.text?.includes('**Desk** (this device) · Linux | $5.00')).toBe(true)
      expect(table?.text?.includes('Laptop · macOS | $2.00')).toBe(true)
      expect(table?.text?.includes('**All devices** | **$7.00**')).toBe(true)
      expect((await ui.find({ text: /5-hour limit\*\* at 40%: Desk \$5\.00 \(71%\) · Laptop \$2\.00 \(29%\)/ })) !== undefined).toBe(true)
      expect((await ui.find({ text: /Synced 12:00 through the folder/ })) !== undefined).toBe(true)
      expect((await ui.find({ key: 'dev-sync' }))?.type).toBe('Button')

      // The period tabs fold both devices until told to show this one alone.
      await ui.press({ key: 'tab-days' })
      expect((await ui.find({ text: /All 2 devices together/ })) !== undefined).toBe(true)
      expect((await ui.find({ type: 'Markdown', text: /\*\*\$7\.00\*\*/ })) !== undefined).toBe(true)
      await ui.press({ key: 'scope' })
      expect((await ui.find({ text: /This device only/ })) !== undefined).toBe(true)
      expect((await ui.find({ type: 'Markdown', text: /\*\*\$5\.00\*\*/ })) !== undefined).toBe(true)
      await ui.press({ key: 'scope' })
      await ui.press({ key: 'tab-patterns' })
      expect((await ui.find({ text: /Busiest: / })) !== undefined).toBe(true)
      await ui.press({ key: 'tab-devices' })
      await ui.unmount()
    }

    // The budget counts both devices: $7 of $6.
    expect(toasts.some(text => text.startsWith('Daily budget reached: $7.00 of $6.00 today across your devices'))).toBe(true)

    // Renaming publishes the new name; the laptop is forgotten by its name.
    const renamed = await $.command.run({ ...COMMAND, command: 'devices', args: 'name Tower' })
    expect('text' in renamed ? renamed.text : '').toBe('This device is now "Tower".')
    expect((JSON.parse(files.get(mine[0] ?? '') ?? '{}') as DeviceDoc).name).toBe('Tower')
    const forgot = await $.command.run({ ...COMMAND, command: 'devices', args: 'forget laptop' })
    expect('text' in forgot ? forgot.text : '').toBe('Forgot "Laptop". A device that is still in use comes back at its next sync.')
    expect((JSON.parse(files.get(`${DRIVE}/usage-pilot-laptop.json`) ?? '{}') as DeviceDoc).gone).toBe(true)

    // The export lists what is left, per day, device and model.
    const exported = await $.command.run({ ...COMMAND, command: 'tokens', args: 'export' })
    expect('text' in exported ? exported.text : '').toMatch(/^Exported 1 rows \(per day, device and model\) to \/home\/me\/\.claude\/usage-pilot\/usage-/)
    const csv = [...files.entries()].find(([path]) => path.endsWith('.csv'))?.[1] ?? ''
    expect(/,Tower,[0-9a-f]{12},claude-opus-5-5,2,0,250000,0,0,0,5\.0000\n/.test(csv)).toBe(true)
  },
)

test('with no sync set up the devices tab shows this device and how to add the rest', async ($, on) => {
  const files = new Map([[TRANSCRIPT, [reply('a', NOW - HOUR, 200_000), ''].join('\n')]])
  const { clock } = world(on, files)

  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  // Nothing is written anywhere but the plugin's own store.
  expect([...files.keys()]).toEqual([TRANSCRIPT])

  const answer = await $.command.run({ ...COMMAND, command: 'devices', args: '' })
  expect(('text' in answer ? (answer.text ?? '') : '').startsWith('Device sync is off')).toBe(true)
  await clock.advance(10)
  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  expect((await ui.find({ text: /Device sync is off: only this device is shown/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Markdown', text: /desk\*\* \(this device\) · Linux \| \$4\.00/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Markdown', text: /Sync folder/ })) !== undefined).toBe(true)
  expect(await ui.find({ key: 'dev-sync' })).toBe(undefined)
  await ui.unmount()
})

test('a sync folder that is no full path is refused, not made inside the project', { options: { syncFolder: 'Drive/usage-pilot' } }, async ($, on) => {
  const files = new Map([[TRANSCRIPT, [reply('a', NOW - HOUR, 200_000), ''].join('\n')]])
  const { clock } = world(on, files)

  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  expect([...files.keys()]).toEqual([TRANSCRIPT])
  const answer = await $.command.run({ ...COMMAND, command: 'devices', args: '' })
  expect('text' in answer ? answer.text : '').toBe(
    'Device sync failed: the sync folder "Drive/usage-pilot" must be a full path, or start with ~.',
  )
})

test('the usage bar adds what all devices used today', { options: { syncFolder: '~/Drive/usage-pilot' } }, async ($, on) => {
  const files = new Map([
    [TRANSCRIPT, [reply('a', NOW - HOUR, 200_000), ''].join('\n')],
    [`${DRIVE}/usage-pilot-laptop.json`, JSON.stringify(LAPTOP)],
  ])
  const { clock } = world(on, files)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  await clock.advance(100)

  const band = {
    plugin: 'usage-pilot',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 140, scroll: { offset: 0, bodyRows: 3 }, view: {} },
  } as const
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...band, surface })
    expect((await ui.find({ type: 'Text', text: /today/ }))?.text).toBe('· today $4.00')
    expect((await ui.find({ type: 'Text', text: /devices/ }))?.text).toBe('· 2 devices $6.00')
    await ui.unmount()
  }
})

test('a live request is priced by the lifetime of its cache write, and logged where there are no transcripts', async ($, on) => {
  // As in Cowork: no transcripts on disk, so the history is the plugin's own log.
  const { clock } = world(on, new Map())
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: {
        model: 'claude-opus-5-5',
        input_tokens: 1_000,
        output_tokens: 2_000,
        cache_read_input_tokens: 100_000,
        cache_creation_input_tokens: 10_000,
        // The whole write is for one hour: $8 per MTok, not the $5 of a five-minute one.
        ephemeral_1h_input_tokens: 10_000,
        ephemeral_5m_input_tokens: 0,
      },
    }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const step = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 })
  for await (const _ of step) void _
  await step.result
  await $.turn.complete({ answer: 'ok', durationMs: 64_000, isAborted: false, turnId: 't1', reason: 'answer' })
  // The scan that follows a turn.
  await clock.advance(21_000)

  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  // 1k in ($4) + 2k out ($20) + 100k read ($0.20) + 10k written for 1h ($8) per MTok = $0.144.
  expect((await ui.find({ type: 'Text', text: /^Session / }))?.text).toBe(
    'Session $0.14 · 1 requests · in 1.0k · out 2.0k · cache read 100k · cache write 10k',
  )
  expect((await ui.find({ type: 'Text', text: /^Last turn/ }))?.text).toBe('Last turn: $0.14 · 1 requests · 1m 04s · out 2.0k')
  expect((await ui.find({ type: 'Text', text: /^Today \$/ }))?.text?.startsWith('Today $0.14 · this week $0.14')).toBe(true)
  expect((await ui.find({ text: /history is this plugin's own log/ })) !== undefined).toBe(true)
  // The cache clock runs from that request, at the lifetime it wrote with.
  expect((await ui.find({ text: /Prompt cache .* of 1h left/ })) !== undefined).toBe(true)
  await ui.unmount()

  const row = await $.ui.mount({ plugin: 'usage-pilot', component: 'TurnDuration', surface: 'desktop', props: { word: 'Baked', durationMs: 64_000 } })
  expect((await row.find({ type: 'Text', text: /req/ }))?.text).toBe('· ≈ $0.14 · 1 req · cache 90%')
  await row.unmount()
})

test('a cloud session publishes as soon as a turn is over, and once more when it ends', { options: { syncFolder: '~/Drive/usage-pilot' } }, async ($, on) => {
  const files = new Map([[TRANSCRIPT, [reply('a', NOW - HOUR, 200_000), ''].join('\n')]])
  const { clock } = world(on, files, { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_01' })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  const shared = `${DRIVE}/usage-pilot-cloud.json`
  const requests = () => {
    const doc = JSON.parse(files.get(shared) ?? '{"parts":{}}') as DeviceDoc

    return Object.values(doc.parts).reduce((sum, part) => sum + part.rows.reduce((s, r) => s + (r[2] ?? 0), 0), 0)
  }

  // Asked to sync before anything is read, it publishes nothing rather than an empty part.
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ ...COMMAND, command: 'devices', args: 'sync' })
  expect(files.has(shared)).toBe(false)

  await clock.advance(3_500)
  await clock.advance(100)
  expect(requests()).toBe(1)

  // A turn adds a reply to the transcript: a few seconds later it is in the shared file,
  // not five minutes later, when this machine may be gone.
  await $.turn.start({ text: 'hi', turnId: 't1' })
  files.set(TRANSCRIPT, files.get(TRANSCRIPT) + reply('b', NOW, 50_000) + '\n')
  await $.turn.complete({ answer: 'ok', durationMs: 5_000, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(5_500)
  await clock.advance(100)
  expect(requests()).toBe(2)
  expect((JSON.parse(files.get(shared) ?? '{}') as DeviceDoc).name).toBe('Cloud sessions')

  // What is written after the last scan goes out when the session ends.
  files.set(TRANSCRIPT, files.get(TRANSCRIPT) + reply('c', NOW, 50_000) + '\n')
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 's1', resume: { id: 's1' } })
  expect(requests()).toBe(3)
})

/** GitHub's gist API beneath the plugin: one account, reached with the token `github_pat_good_token_0123456789`. */
function hub(on: On) {
  const gists: { id: string; created_at: string; files: Record<string, { content: string }> }[] = []
  const answer = (status: number, body: unknown) => ({
    value: { status, ok: status >= 200 && status < 300, headers: {}, text: JSON.stringify(body) },
  })
  on('http.fetch', (_, e) => {
    const path = e.url.replace('https://api.github.com', '')
    const method = e.init?.method ?? 'GET'
    const headers = (e.init?.headers ?? {}) as Record<string, string>
    const body = typeof e.init?.body === 'string' ? e.init.body : '{}'
    if (headers.authorization !== 'Bearer github_pat_good_token_0123456789') return answer(401, {})
    if (method === 'GET' && path.startsWith('/gists?')) return answer(200, gists)
    if (method === 'POST' && path === '/gists') {
      const made = { id: `g${gists.length + 1}`, created_at: `2026-11-${10 + gists.length}`, files: (JSON.parse(body) as { files: Record<string, { content: string }> }).files }
      gists.push(made)

      return answer(201, made)
    }
    const gist = gists.find(g => path === `/gists/${g.id}`)
    if (!gist) return answer(404, {})
    if (method === 'PATCH') Object.assign(gist.files, (JSON.parse(body) as { files: Record<string, { content: string }> }).files)

    return answer(200, gist)
  })

  return gists
}

const COWORK = { CLAUDE_CODE_ENTRYPOINT: 'local-agent', HOSTNAME: 'claude', CLAUDE_CODE_WORKSPACE_HOST_PATHS: 'C:\\Users\\Ann\\Documents' }

test('in Cowork the devices are linked from the Devices tab, with no settings screen and no folder', async ($, on) => {
  // As Cowork is: no transcripts, a machine of its own, panes drawn.
  const files = new Map<string, string>()
  const { clock, toasts } = world(on, files, COWORK)
  const gists = hub(on)
  const tools: string[] = []
  on('tool.register', (_, e) => {
    tools.push(e.name)

    return { value: { tool: `mcp__usage-pilot__${e.name}` } }
  })
  // The laptop is in the account's gist already.
  gists.push({
    id: 'g1',
    created_at: '2026-11-01',
    files: { 'usage-pilot-sync.md': { content: 'note' }, 'usage-pilot-laptop.json': { content: JSON.stringify(LAPTOP) } },
  })

  await $.session.start({ cwd: '/sessions/abc', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  // Claude can read the numbers itself there.
  expect(tools).toEqual(['usage_report'])

  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  await ui.press({ key: 'tab-devices' })
  expect((await ui.find({ text: /A sync folder does not work in Cowork/ })) !== undefined).toBe(true)
  expect((await ui.find({ key: 'dev-link' }))?.type).toBe('Input')
  expect((await ui.find({ type: 'Markdown', text: /\*\*Cowork\*\* \(this device\) · Cowork/ })) !== undefined).toBe(true)

  // Something that is no token is refused; a token GitHub refuses is kept and told.
  await ui.input({ key: 'dev-link', text: 'hello there' })
  await clock.advance(10)
  expect(toasts.at(-1)?.startsWith('That is neither a GitHub token nor a full folder path')).toBe(true)
  await ui.input({ key: 'dev-link', text: 'github_pat_wrong_token_0123456789' })
  await clock.advance(10)
  expect(toasts.at(-1)?.startsWith('Saved, but the first sync failed: GitHub did not accept the token (401)')).toBe(true)

  // The right one links at once and finds the laptop.
  await ui.input({ key: 'dev-link', text: ' github_pat_good_token_0123456789 ' })
  await clock.advance(10)
  expect(toasts.at(-1)).toBe('Linked through a private GitHub gist. Found 1 other device.')
  expect((await ui.find({ text: /Synced 12:00 through a private GitHub gist/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Markdown', text: /Laptop · macOS \| \$2\.00/ })) !== undefined).toBe(true)
  expect((await ui.find({ key: 'dev-unlink' }))?.type).toBe('Button')
  await ui.unmount()

  // Nothing was written to a folder: Cowork's machine holds none of the computer's.
  expect([...files.keys()]).toEqual([])
  const answer = await $.command.run({ ...COMMAND, command: 'devices', args: 'unlink' })
  expect(('text' in answer ? (answer.text ?? '') : '').startsWith('Unlinked')).toBe(true)
  const linked = await $.command.run({ ...COMMAND, command: 'devices', args: 'link github_pat_good_token_0123456789' })
  expect('text' in linked ? linked.text : '').toBe('Linked through a private GitHub gist. Found 1 other device.')
})

test('a sync folder set for the computer is not made inside Cowork: the token beside it is used', { options: { syncFolder: '~/OneDrive/usage-pilot' } }, async ($, on) => {
  const files = new Map<string, string>()
  const { clock } = world(on, files, COWORK)
  hub(on)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__usage-pilot__${e.name}` } }))

  await $.session.start({ cwd: '/sessions/abc', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  const off = await $.command.run({ ...COMMAND, command: 'devices', args: '' })
  expect(('text' in off ? (off.text ?? '') : '').includes('where Cowork cannot reach it')).toBe(true)
  expect([...files.keys()]).toEqual([])
})

test('where no pane is drawn, /tokens answers with the numbers, and Claude can read them in Cowork', async ($, on) => {
  const files = new Map([[TRANSCRIPT, [reply('a', NOW - HOUR, 200_000), ''].join('\n')]])
  const { clock } = world(on, files, COWORK, { isPlaced: false })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__usage-pilot__${e.name}` } }))

  await $.session.start({ cwd: '/sessions/abc', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  const answer = await $.command.run({ ...COMMAND, command: 'tokens', args: '' })
  const text = 'text' in answer ? (answer.text ?? '') : ''
  expect(text.includes('Limits: 5-hour limit 40%, resets in 1h 59m.')).toBe(true)
  expect(text.includes('Usage: today $4.00 · this week $4.00 · this month $4.00 · all time $4.00.')).toBe(true)
  expect(text.includes('Device sync is off')).toBe(true)

  const told = await $.tool.run({ tool: 'mcp__usage-pilot__usage_report' } as never)
  expect(String((told as { result?: unknown }).result).includes('Usage: today $4.00')).toBe(true)
})

test('tasks that run side by side each add to the log, and none writes over another', async ($, on) => {
  const store = new Map<string, unknown>()
  const { clock } = world(on, new Map(), COWORK, { store })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__usage-pilot__${e.name}` } }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: { model: 'claude-opus-5-5', input_tokens: 0, output_tokens: 50_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.session.start({ cwd: '/sessions/abc', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  // Another task saved $2 to the same log after this one read it.
  store.set('ledger-v1', { models: ['claude-opus-5-5'], rows: [[H, 0, 3, 0, 100_000, 0, 0, 0, 2_000_000]] })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  const step = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 })
  for await (const _ of step) void _
  await step.result
  await $.turn.complete({ answer: 'ok', durationMs: 5_000, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(6_000)

  // 50k out at $20 per MTok is $1.00, beside the other task's $2.00: both are in the log, and shown.
  const log = store.get('ledger-v1') as { rows: number[][] }
  expect(log.rows.map(r => [r[2], r[8]])).toEqual([[4, 3_000_000]])
  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^Today \$/ }))?.text?.startsWith('Today $3.00')).toBe(true)
  await ui.unmount()
})

test('a limit that has reset stops showing its old figure, and a compaction shrinks the context shown', async ($, on) => {
  // The engine keeps its last reading until the next request: 95% of a week that ends in ten minutes.
  const reading = { tokens: 600_000, weekly: 95, resetsAt: NOW + 10 * 60_000 }
  const { clock, toasts } = world(on, new Map(), {}, { usage: () => reading })
  const summary = [{ role: 'user', text: 'What was done so far.', toolUses: [] }] as never
  on('session.compact', () => ({ messages: summary, tokensBefore: 600_000, tokensAfter: 40_000 }))

  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  const text = async () => {
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const all = (await ui.findAll({ type: 'Text' })).map(t => t.text).join(' ')
    await ui.unmount()

    return all
  }
  expect(/ctx 60% .*7d 95%/.test(await text())).toBe(true)

  // The reset passes with no request made: the old 95% is gone, and a toast says why.
  await clock.advance(11 * 60_000)
  expect(/7d 0%/.test(await text())).toBe(true)
  expect(toasts.filter(t => t.startsWith('Weekly limit has reset')).length).toBe(1)
  // The engine's reading is still the old one a minute later: it stays reset, with no second toast.
  await clock.advance(60_000)
  expect(/7d 0%/.test(await text())).toBe(true)
  expect(toasts.filter(t => t.startsWith('Weekly limit has reset')).length).toBe(1)

  // A compaction: the context is what is left, at once.
  await $.session.compact({ trigger: 'manual', messages: summary })
  expect(/ctx 4% /.test(await text())).toBe(true)
  // The engine still counts 600k until the next request: the bar keeps what the compaction left.
  await clock.advance(20_000)
  expect(/ctx 4% /.test(await text())).toBe(true)
})

test('a preflight check and a handoff wait for a yes before a model is called', async ($, on) => {
  const { clock } = world(on, new Map())
  const calls: string[] = []
  on('model.complete', () => {
    calls.push('complete')

    return {
      value: {
        isAnswered: true as const,
        text: JSON.stringify({ complexity: 'simple', effort: 'low', effortReason: 'a rename', plan: ['rename it'], steps: 2, outputTokens: 300, improved: 'Rename foo to bar in src/a.ts', questions: [], savings: '' }),
        usage: { input_tokens: 500, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }
  })
  on('model.fork', () => {
    calls.push('fork')

    return { value: { isAnswered: true as const, text: '# Handoff\n\nGoal: rename.', usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 0 } } }
  })
  on('session.messages', () => ({ value: [] }))
  on('session.cwd', () => ({ value: '/work/app' }))
  on('ui.close', () => ({ value: undefined }))

  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)

  await $.command.run({ ...COMMAND, command: 'preflight', args: 'rename foo to bar' })
  await clock.advance(10)
  const pf = await $.ui.mount({ ...pane, requestId: 'usage-pilot-preflight', props: { ...pane.props, title: 'Preflight' }, surface: 'desktop' })
  expect((await pf.find({ text: /^Check this prompt first\? .* about <?\$0\.\d+ at API prices/ })) !== undefined).toBe(true)
  expect(calls).toEqual([])
  await pf.press({ key: 'pf-confirm' })
  await clock.advance(10)
  expect(calls).toEqual(['complete'])
  expect((await pf.find({ key: 'pf-send-improved' }))?.type).toBe('Button')
  await pf.unmount()

  await $.command.run({ ...COMMAND, command: 'handoff', args: 'the rename' })
  await clock.advance(10)
  const ho = await $.ui.mount({ ...pane, requestId: 'usage-pilot-handoff', props: { ...pane.props, title: 'Handoff' }, surface: 'desktop' })
  expect((await ho.find({ text: /^Write a handoff of this chat\? .* Focus: the rename\.$/ })) !== undefined).toBe(true)
  expect(calls).toEqual(['complete'])
  await ho.press({ key: 'ho-confirm' })
  await clock.advance(10)
  expect(calls).toEqual(['complete', 'fork'])
  expect((await ho.find({ key: 'ho-fresh' }))?.type).toBe('Button')
  await ho.unmount()
})

test('with the question turned off a preflight check runs at once', { options: { confirmCalls: false } }, async ($, on) => {
  const { clock } = world(on, new Map())
  let calls = 0
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: false as const, reason: 'aborted' as const, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
  })
  on('session.messages', () => ({ value: [] }))

  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  await $.command.run({ ...COMMAND, command: 'preflight', args: 'rename foo to bar' })
  await clock.advance(10)
  expect(calls).toBe(1)
})
