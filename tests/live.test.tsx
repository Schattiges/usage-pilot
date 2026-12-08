import { expect, mock, test } from 'claude-code/testing'
import type { On, PromptCacheMissCause } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

const NOW = Date.parse('2026-11-18T12:00:00Z')
const HOUR = 3_600_000
const MINUTE = 60_000
const HOME = '/home/me'
const TRANSCRIPT = `${HOME}/.claude/projects/-work-app/s1.jsonl`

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

const band = {
  plugin: 'usage-pilot',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 140, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

const COMMAND = { origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } } as const

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Cache = { isWarm: boolean; ttl: '5m' | '1h'; expiresAt?: number; lastMissCauses?: PromptCacheMissCause[] }
type Usage = { input?: number; output?: number; read?: number; write?: number }

/** The machine beneath the plugin: a disk in memory, a clock the test moves, and a session the test steers. */
function world(on: On, files = new Map<string, string>()) {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  mock.env(on, { HOME, HOSTNAME: 'desk' })
  const toasts: string[] = []
  const notes: string[] = []
  const session: { limits: Limit[]; cache?: Cache; next: Usage; context: { window: number; tokens?: number; percent?: number } } = {
    limits: [{ kind: 'five_hour', percentUsed: 40, resetsAt: new Date(NOW + 2 * HOUR).toISOString() }],
    next: {},
    context: { window: 1_000_000 },
  }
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
  on('session.messages', () => ({ value: [] }))
  on('session.cwd', () => ({ value: '/work/app' }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: session.context,
      rateLimits: session.limits,
      ...(session.cache ? { promptCache: session.cache } : {}),
    },
  }))
  on('ui.open', () => ({ value: { isPlaced: true as const } }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.notify', (_, e) => {
    notes.push(e.text)

    return { value: { isSent: true as const, channel: 'client' as const } }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    const u = session.next

    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: {
        model: 'claude-opus-5-5',
        input_tokens: u.input ?? 0,
        output_tokens: u.output ?? 0,
        cache_read_input_tokens: u.read ?? 0,
        cache_creation_input_tokens: u.write ?? 0,
        ephemeral_1h_input_tokens: u.write ?? 0,
        ephemeral_5m_input_tokens: 0,
      },
    }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  return { clock, toasts, notes, session }
}

type Engine = Parameters<TestBody>[0]

/** One turn of one request, with the usage the API would report for it. */
async function turn($: Engine, w: ReturnType<typeof world>, id: string, text: string, usage: Usage, ms = 5_000) {
  w.session.next = usage
  await $.turn.start({ text, turnId: id })
  const step = $.turn.step({ turnId: id, index: 0, model: 'claude-opus-5-5', messageCount: 1 })
  for await (const _ of step) void _
  await step.result
  await $.turn.complete({ answer: 'ok', durationMs: ms, isAborted: false, turnId: id, reason: 'answer' })
}

test('a cold start is told with its cause; a big file read or a compaction is not one', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await w.clock.advance(3_500)

  // The first request writes the cache: nothing was lost.
  await turn($, w, 't1', 'fix the login bug in auth.ts', { input: 1_000, output: 500, write: 100_000 })
  // A step that reads a big file writes 60k new tokens over a fully read cache.
  await w.clock.advance(10_000)
  await turn($, w, 't2', 'now read the whole log', { input: 1_000, output: 500, read: 100_000, write: 60_000 })
  expect(w.toasts.some(text => text.startsWith('Cache was cold'))).toBe(false)

  // Two hours idle: the cache is gone and the next request writes all 161k again.
  await w.clock.advance(2 * HOUR)
  w.session.cache = { isWarm: false, ttl: '1h', lastMissCauses: ['ttl_expired_1h'] }
  await turn($, w, 't3', 'and add a test', { input: 1_000, output: 500, write: 165_000 })
  // 161k at $8 (1h write) instead of $0.20 (read) per MTok.
  expect(w.toasts.filter(text => text.startsWith('Cache was cold'))).toEqual([
    'Cache was cold: it expired after an hour idle. It re-wrote 161k tokens (≈ $1.26 extra).',
  ])

  // After a compaction the prompt is a fraction of what it was: no keep-warm would have saved that.
  await w.clock.advance(10_000)
  await turn($, w, 't4', 'carry on', { input: 1_000, output: 500, write: 30_000 })
  expect(w.toasts.filter(text => text.startsWith('Cache was cold')).length).toBe(1)

  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^Cold starts in this chat/ }))?.text).toBe(
    'Cold starts in this chat: 1, ≈ $1.26 extra in all.',
  )
  expect((await ui.find({ type: 'Text', text: /^Last cold start/ }))?.text).toMatch(
    /re-wrote 161k tokens because it expired after an hour idle \(≈ \$1\.26 extra\)\.$/,
  )

  // The Turns tab lists the chat turn by turn, newest first, the cold one marked.
  await ui.press({ key: 'tab-turns' })
  const table = (await ui.find({ type: 'Markdown', text: /Prompt/ }))?.text ?? ''
  const rows = table.split('\n').slice(2)
  expect(rows.length).toBe(4)
  expect(rows[0]?.includes('carry on')).toBe(true)
  expect(rows[1]?.includes('and add a test ○')).toBe(true)
  expect(rows[3]?.includes('fix the login bug in auth.ts |')).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^4 turns in this chat/ })) !== undefined).toBe(true)
  expect((await ui.find({ text: /1 turn began on a cold cache/ })) !== undefined).toBe(true)
  await ui.unmount()

  // The turn's own row says so too.
  const row = await $.ui.mount({ plugin: 'usage-pilot', component: 'TurnDuration', surface: 'desktop', props: { word: 'Baked', durationMs: 5_000 } })
  expect((await row.find({ type: 'Text', text: /req/ }))?.text?.endsWith('1 req · cache 0%')).toBe(true)
  await row.unmount()
})

test("the cache clock and lifetime follow Claude Code's own reading", async ($, on) => {
  const w = world(on)
  // A resumed chat: the engine knows its cache was written 20 minutes ago, for an hour.
  w.session.cache = { isWarm: true, ttl: '1h', expiresAt: NOW + 40 * MINUTE }
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...band, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /hot/ }))?.text).toBe('● hot 40m')
  await ui.unmount()

  const answer = await $.command.run({ ...COMMAND, command: 'cache', args: '' })
  expect('text' in answer ? answer.text : '').toMatch(/^Cache hot: 40m left \(1h lifetime, as Claude Code reports it\)/)
})

test('a chat resumed after hours pays for a cold start on its first message, and is told', async ($, on) => {
  const w = world(on)
  // The engine knows the chat's last request: 150k tokens, its one-hour cache gone three hours ago.
  w.session.context = { window: 1_000_000, tokens: 150_000, percent: 15 }
  w.session.cache = { isWarm: false, ttl: '1h', expiresAt: NOW - 3 * HOUR }
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...band, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /cold/ }))?.text).toBe('○ cold 3h')
  // 150k at $8 (1h write) instead of $0.20 (read) per MTok.
  expect((await ui.find({ type: 'Text', text: /next msg/ }))?.text).toBe('(next msg +$1.17)')
  await ui.unmount()

  await turn($, w, 't1', 'where were we', { input: 500, output: 300, write: 151_000 })
  expect(w.toasts.filter(text => text.startsWith('Cache was cold'))).toEqual([
    'Cache was cold after 4h 00m idle. It re-wrote 150k tokens (≈ $1.17 extra).',
  ])
})

test('a limit that resets while the chat is idle is told once, and reads as reset', async ($, on) => {
  const w = world(on)
  w.session.limits = [{ kind: 'five_hour', percentUsed: 85, resetsAt: new Date(NOW + 30 * MINUTE).toISOString() }]
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await w.clock.advance(29 * MINUTE)
  expect(w.toasts.some(text => text.includes('has reset'))).toBe(false)

  await w.clock.advance(2 * MINUTE)
  const told = '5-hour limit has reset (it was at 85%): a fresh window is open.'
  expect(w.toasts.filter(text => text.includes('has reset'))).toEqual([told])
  // From 80% on it is worth a notification: the person may have walked away to wait for it.
  expect(w.notes).toEqual([told])

  const ui = await $.ui.mount({ ...band, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^reset$/ }))?.text).toBe('reset')
  await ui.unmount()
  const stats = await $.ui.mount({ ...pane, surface: 'desktop' })
  expect((await stats.find({ text: /5-hour limit reset · a fresh window is open/ })) !== undefined).toBe(true)
  await stats.unmount()

  await w.clock.advance(10 * MINUTE)
  expect(w.toasts.filter(text => text.includes('has reset')).length).toBe(1)
})

test('with notifications off a reset is a toast alone', { options: { notifyReset: false } }, async ($, on) => {
  const w = world(on)
  w.session.limits = [{ kind: 'five_hour', percentUsed: 95, resetsAt: new Date(NOW + MINUTE).toISOString() }]
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await w.clock.advance(2 * MINUTE)
  expect(w.toasts.filter(text => text.includes('has reset')).length).toBe(1)
  expect(w.notes).toEqual([])
})

test('a limit is warned about once per level, and before it runs out at the pace of the hour', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const resetsAt = new Date(NOW + 2 * HOUR).toISOString()
  const measure = (percentUsed: number) =>
    $.session.measure({ context: { window: 1_000_000 }, rateLimits: [{ kind: 'five_hour', percentUsed, resetsAt }], changed: ['rateLimits'] })

  // A busy turn measures after every request; the burn rate still spans the whole time.
  for (let i = 0; i < 360; i++) {
    await w.clock.advance(2_000)
    await measure(40)
  }
  expect(w.toasts.length).toBe(0)
  await w.clock.advance(1_000)
  await measure(55)
  // 15 points in 12 minutes is 75%/h: the 45 left last 36 minutes, the window 1h 48m.
  const runway = w.toasts.filter(text => text.includes('at this pace'))
  expect(runway.length).toBe(1)
  expect(runway[0]).toMatch(/^5-hour limit at 55%: at this pace \(≈ 75%\/h\) it is used up in 36m \d\ds, 1h 1\dm before it resets\./)
  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Burn rate ≈ 7\d\.\d%\/h/ })) !== undefined).toBe(true)
  await ui.unmount()

  await measure(76)
  await measure(77)
  expect(w.toasts.filter(text => text.startsWith('5-hour limit at 7')).length).toBe(1)
  await measure(92)
  expect(w.toasts.at(-1)).toMatch(/^5-hour limit at 92%, resets in 1h 4\dm\. Lower the effort/)
  await measure(93)
  // Three words in all: the runway, 75% and 90%.
  expect(w.toasts.length).toBe(3)
})

test('what a command answers is shown to the person and kept out of the context', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await w.clock.advance(3_500)

  for (const [command, args] of [
    ['cache', ''],
    ['tokens', ''],
    ['devices', ''],
    ['keepwarm', 'on'],
    ['handoff-load', ''],
  ] as const) {
    const answer = await $.command.run({ ...COMMAND, command, args })
    expect('isTextDisplayOnly' in answer && answer.isTextDisplayOnly).toBe(true)
  }

  // /tokens sums the session up in a line and opens the tab it names.
  const sum = await $.command.run({ ...COMMAND, command: 'tokens', args: 'turns' })
  expect('text' in sum ? sum.text : '').toMatch(/^ctx – · 5h 40% · cache – · \$0 · today \$0\.\nOpened Token stats at turns\.$/)
  await w.clock.advance(10)
  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  expect((await ui.find({ text: /^No finished turn in this chat yet/ })) !== undefined).toBe(true)
  await ui.unmount()

  const wrong = await $.command.run({ ...COMMAND, command: 'tokens', args: 'yesterday' })
  expect('text' in wrong ? wrong.text : '').toMatch(/^"yesterday" is no tab of Token stats\. Try \/tokens with one of: now, context, turns, /)
  const warm = await $.command.run({ ...COMMAND, command: 'keepwarm', args: 'maybe' })
  expect('text' in warm ? warm.text : '').toBe('Use /keepwarm on, /keepwarm off, or /keepwarm alone to switch it.')
  const forget = await $.command.run({ ...COMMAND, command: 'devices', args: 'forget laptop' })
  expect('text' in forget ? forget.text : '').toBe('Device sync is off, so there is no other device to forget.')
})

test('a budget is told at four fifths, then when it is reached', { options: { dailyBudgetUsd: 6 } }, async ($, on) => {
  const reply = (id: string, out: number) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date(NOW - MINUTE).toISOString(),
      requestId: `req_${id}`,
      sessionId: 's1',
      cwd: '/work/app',
      message: {
        id: `msg_${id}`,
        model: 'claude-opus-5-5',
        // $20 per MTok out: 250k is $5.00.
        usage: { input_tokens: 0, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    })
  const files = new Map([[TRANSCRIPT, reply('a', 250_000) + '\n']])
  const w = world(on, files)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await w.clock.advance(3_500)
  await w.clock.advance(100)
  expect(w.toasts.filter(text => text.startsWith('Daily budget'))).toEqual([
    'Daily budget 83% used: $5.00 of $6.00 today (API prices).',
  ])

  files.set(TRANSCRIPT, files.get(TRANSCRIPT) + reply('b', 100_000) + '\n')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete({ answer: 'ok', durationMs: 5_000, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.advance(21_000)
  await w.clock.advance(100)
  expect(w.toasts.filter(text => text.startsWith('Daily budget')).at(-1)).toBe(
    'Daily budget reached: $7.00 of $6.00 today (API prices).',
  )
  expect(w.toasts.filter(text => text.startsWith('Daily budget')).length).toBe(2)
})

test('auto effort counts what it picked and drops a pick that was never sent', { options: { preflight: 'auto' } }, async ($, on) => {
  const w = world(on)
  let level = 'low'
  on('model.classify', () => ({ value: level }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await w.clock.advance(3_500)
  const submit = (text: string) => $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false })

  await submit('rename foo to bar')
  expect(w.toasts.at(-1)).toBe('Auto effort: low for this prompt (session: default).')
  level = 'high'
  await submit('find out why login fails')
  await submit('and why the tests are flaky')

  const ui = await $.ui.mount({ ...pane, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^Auto effort picked/ }))?.text).toBe('Auto effort picked high 2x · low 1x in this chat.')
  expect((await ui.find({ type: 'Text', text: /next turn at high/ })) !== undefined).toBe(true)
  await ui.unmount()
})
