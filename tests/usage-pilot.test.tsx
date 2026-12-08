import { expect, test } from 'claude-code/testing'

import type { Handoff, Live, Preflight, TurnTag } from '../types'
import {
  burnRate,
  cacheLine,
  cacheSavings,
  cacheState,
  contextAdvice,
  contextParts,
  measureContext,
  missCause,
  monthForecast,
  parseAnalysis,
  projectAtReset,
  runway,
  settleLimits,
  statusText,
} from '../hooks/brain'
import { costOf, estimateTurn, ratesFor } from '../hooks/pricing'
import { latestTtl, parseTranscript, summarize } from '../hooks/scan'
import { clip, coldDur, tok, usd } from '../hooks/fmt'
import { DEFAULT_PREFS, EMPTY_LIVE } from '../hooks/state'

const NOW = Date.parse('2026-11-18T12:00:00Z')
const HOUR = 3_600_000

const LIVE: Live = {
  ...EMPTY_LIVE,
  model: 'claude-opus-5-5',
  effort: 'medium',
  contextTokens: 84_000,
  contextWindow: 1_000_000,
  contextPercent: 8,
  rateLimits: [
    { kind: 'five_hour', percentUsed: 23, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
    { kind: 'seven_day', percentUsed: 41 },
  ],
  lastRefreshAt: NOW - 60_000,
  ttlMs: HOUR,
  ttlLabel: '1h',
  ttlSource: 'detected',
  ownUsd: 2.5,
  sessionUsd: 2.4,
  steps: 40,
}

const PREFLIGHT: Preflight = {
  id: 1,
  text: 'fix the login bug',
  status: 'ready',
  effort: 'high',
  effortReason: 'Debugging with an unknown cause across files.',
  plan: ['Read the auth code', 'Reproduce', 'Fix and test'],
  improved: 'Find and fix why login fails after a password reset; add a test.',
  questions: ['Which environment shows it?'],
  savings: 'Name the auth file.',
  base: { context: 84_000, steps: 8, output: 4_000, isCold: false, model: 'claude-opus-5-5' },
  chosenEffort: 'keep',
  helperUsd: 0.0004,
}

const HANDOFF: Handoff = { status: 'ready', text: '# Handoff: login\n## Goal\nFix login.', at: NOW, usd: 0.03 }

const SHAPES: Record<string, string> = {
  live: 'live-1',
  history: 'history-2',
  allHistory: 'history-2',
  devices: 'devices-1',
  preflight: 'preflight-1',
  handoff: 'handoff-1',
  prefs: 'prefs-2',
  turnCosts: 'turns-1',
  bloat: 'bloat-1',
}

/** Answers `$.state.get` as a session holding these values would. */
function seed(values: Record<string, unknown>) {
  return (_: unknown, e: { key: string }) => {
    const shape = SHAPES[e.key]
    if (!(e.key in values)) return { value: { value: undefined, version: 0 } }
    const value = values[e.key]

    return { value: { value: shape ? { shape, value } : value, version: 1 } }
  }
}

const BAND = {
  plugin: 'usage-pilot',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 140,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

const pane = (requestId: string) =>
  ({
    plugin: 'usage-pilot',
    component: 'Pane',
    requestId,
    props: {
      title: requestId,
      isFocused: false,
      bodyColumns: 100,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 60 },
      view: {},
    },
  }) as const

test('prices a request at API list rates', async () => {
  const usage = {
    input_tokens: 1_000,
    output_tokens: 2_000,
    cache_read_input_tokens: 100_000,
    cache_creation_input_tokens: 10_000,
  }
  // Opus 5.5: $4 in, $20 out, $0.20 read, $5 write (5m), $8 write (1h) per MTok.
  expect(Math.abs(costOf(usage, 'claude-opus-5-5') - 0.114) < 1e-9).toBe(true)
  expect(Math.abs(costOf(usage, 'claude-opus-5-5', '1h') - 0.144) < 1e-9).toBe(true)
  expect(ratesFor('claude-sonnet-5-5').rates.read).toBe(0.1)
  expect(ratesFor('opus').isGuess).toBe(true)
  const est = estimateTurn({ context: 50_000, steps: 4, output: 2_000, isCold: false, model: 'claude-opus-5-5' }, 'medium', '5m')
  expect(est.steps).toBe(4)
  expect(est.usd).toBeGreaterThan(0)
})

test('reads a helper answer, fenced or not', async () => {
  const a = parseAnalysis('```json\n{"effort":"HIGH","plan":["a","b"],"steps":7,"improved":"Do X."}\n```')
  expect(a?.effort).toBe('high')
  expect(a?.plan?.length).toBe(2)
  expect(a?.steps).toBe(7)
  expect(parseAnalysis('no json here')).toBe(undefined)
})

test('counts each response once and folds it by day and model', async () => {
  const line = (id: string, t: number, out: number) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t).toISOString(),
      requestId: `req_${id}`,
      sessionId: 's1',
      cwd: '/work/app',
      message: {
        id: `msg_${id}`,
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 10,
          output_tokens: out,
          cache_read_input_tokens: 1_000,
          cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_1h_input_tokens: 500, ephemeral_5m_input_tokens: 0 },
        },
      },
    })
  // The same response written as two lines (one per content block) counts once.
  const text = [line('a', NOW - HOUR, 100), line('a', NOW - HOUR, 100), line('b', NOW - 2 * HOUR, 50)].join('\n')
  const agg = parseTranscript(text, text.length, NOW)
  const hist = summarize({ v: 2, files: { '/p/s1.jsonl': agg } }, NOW, LIVE.rateLimits, 1)
  expect(hist.total.req).toBe(2)
  expect(hist.total.output).toBe(150)
  expect(hist.models[0]?.label).toBe('Opus 5.5')
  expect(hist.ttl1hShare).toBe(1)
  expect(hist.projects[0]?.label).toBe('app')
})

test('the band shows the limits and its buttons, on every surface', async ($, on) => {
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: NOW, history: null }))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /^23%$/ }))?.text).toBe('23%')
    expect((await ui.find({ type: 'Text', text: /hot/ }))?.text).toBe('● hot 59m')
    expect((await ui.find({ key: 'band-stats' }))?.type).toBe('Button')
    await ui.unmount()
  }
})

test('the stats pane draws the limits and the context', async ($, on) => {
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: NOW, tab: 'now', scanning: '', history: null }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('usage-pilot-stats'), surface })
    expect((await ui.find({ text: /5-hour limit 23% used · 77% left/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /Cache hot/ }))?.type).toBe('Text')
    expect((await ui.find({ key: 'tab-days' }))?.type).toBe('Button')
    await ui.unmount()
  }
})

test('the preflight pane offers the improved prompt and an estimate', async ($, on) => {
  on('state.get', seed({ live: LIVE, preflight: PREFLIGHT, now: NOW }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('usage-pilot-preflight'), surface })
    expect((await ui.find({ type: 'Text', text: /^HIGH$/ }))?.text).toBe('HIGH')
    expect((await ui.find({ type: 'Text', text: /Estimated cost at medium/ }))?.type).toBe('Text')
    expect((await ui.find({ key: 'pf-send-improved' }))?.type).toBe('Button')
    expect((await ui.find({ key: 'pf-effort' }))?.type).toBe('Select')
    await ui.unmount()
  }
})

test('the handoff pane shows the document and its actions', async ($, on) => {
  on('state.get', seed({ handoff: HANDOFF }))

  const ui = await $.ui.mount({ ...pane('usage-pilot-handoff'), surface: 'desktop' })
  expect((await ui.find({ key: 'ho-fresh' }))?.type).toBe('Button')
  expect((await ui.find({ type: 'Markdown' }))?.type).toBe('Markdown')
  await ui.unmount()
})

test('forecasts where a window ends at its average pace', async () => {
  // Two of five hours gone at 20% used: 50% by the reset.
  const w = { kind: 'five_hour', percentUsed: 20, resetsAt: new Date(NOW + 3 * HOUR).toISOString() }
  expect(Math.round(projectAtReset(w, NOW) ?? 0)).toBe(50)
  // Too early to say a minute into the window.
  expect(projectAtReset({ ...w, resetsAt: new Date(NOW + 5 * HOUR - 60_000).toISOString() }, NOW)).toBe(undefined)
})

test('measures what fills the context, largest first', async () => {
  const rows = [
    { role: 'user', text: 'x'.repeat(360), toolUses: [] },
    {
      role: 'assistant',
      text: 'ok',
      toolUses: [
        { tool: 'Read', input: { file_path: String.raw`C:\work\src\big.ts` }, text: 'y'.repeat(36_000) },
        { tool: 'Bash', input: { command: 'npm test' }, text: 'z'.repeat(3_600) },
      ],
    },
  ]
  const b = measureContext(rows, NOW)
  expect(b.kinds[0]?.kind).toBe('Read results')
  expect(b.items[0]?.label).toBe('Read src/big.ts')
  expect(b.items[0]?.tokens).toBe(10_000)
})

test('the turn row shows what the turn cost', async ($, on) => {
  on('state.get', seed({ turnCosts: [{ at: NOW, ms: 64_000, usd: 0.41, steps: 6, hit: 0.92 }] }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>Baked for 1m 4s</Text>
  })
  const base = { plugin: 'usage-pilot', component: 'TurnDuration', surface: 'desktop' } as const

  const ui = await $.ui.mount({ ...base, props: { word: 'Baked', durationMs: 64_300 } })
  expect((await ui.find({ type: 'Text', text: /req/ }))?.text).toBe('· ≈ $0.41 · 6 req · cache 92%')
  await ui.unmount()

  // A turn this mod has no record of keeps the engine's row alone.
  const other = await $.ui.mount({ ...base, props: { word: 'Baked', durationMs: 9_000 } })
  expect(await other.find({ type: 'Text', text: /req/ })).toBe(undefined)
  expect((await other.find({ type: 'Text' }))?.text).toBe('Baked for 1m 4s')
  await other.unmount()
})

test('the context tab breaks the chat down', async ($, on) => {
  const bloat = measureContext(
    [{ role: 'assistant', text: '', toolUses: [{ tool: 'Read', input: { file_path: '/a/b.ts' }, text: 'q'.repeat(36_000) }] }],
    NOW,
  )
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: NOW, tab: 'context', scanning: '', history: null, bloat }))

  const ui = await $.ui.mount({ ...pane('usage-pilot-stats'), surface: 'desktop' })
  expect((await ui.find({ text: /Read results/ })) !== undefined).toBe(true)
  expect((await ui.find({ key: 'ctx-measure' }))?.type).toBe('Button')
  await ui.unmount()
})

test('the cache is hot, cooling near expiry, then cold', async () => {
  const at = (ago: number) => cacheState({ ...LIVE, lastRefreshAt: NOW - ago }, NOW)
  expect(at(60_000).isWarm).toBe(true)
  expect(at(60_000).isCooling).toBe(false)
  expect(at(55 * 60_000).isCooling).toBe(true)
  expect(at(61 * 60_000).isWarm).toBe(false)
  // While a turn runs, every request refreshes it.
  expect(cacheState({ ...LIVE, lastRefreshAt: NOW - 2 * HOUR, isTurnRunning: true }, NOW).isWarm).toBe(true)
})

test('the lifetime comes from the latest main-chat write, not subagents', async () => {
  const row = (hour: number, w5: number, w1: number) => [hour, 0, 1, 0, 0, 0, w5, w1, 0]
  const h = Math.floor(NOW / HOUR)
  const agg = (rows: number[][]) => ({ size: 1, mtimeMs: NOW, sessionId: 's', cwd: '/app', last: NOW, models: ['claude-opus-5-5'], rows })
  // Lots of 5m subagent writes, an older 5m main chat, the newest main chat on 1h.
  const hist = summarize(
    {
      v: 2,
      files: {
        '/p/s1/subagents/agent-a.jsonl': agg([row(h, 900_000, 0)]),
        '/p/old.jsonl': agg([row(h - 30, 50_000, 0)]),
        '/p/new.jsonl': agg([row(h - 1, 0, 40_000)]),
      },
    },
    NOW,
    LIVE.rateLimits,
    3,
  )
  expect(hist.ttl1hShare < 0.5).toBe(true)
  expect(hist.ttlRecent).toBe('1h')
  expect(latestTtl(agg([row(h - 2, 0, 10), row(h - 1, 10, 0)]))).toBe('5m')
})

test('the band says hot with the time left', async ($, on) => {
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: NOW, history: null }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /hot 59m/ })) !== undefined).toBe(true)
})

test('says how long the cache has been cold: minutes, then hours, then days', async () => {
  expect(coldDur(20_000)).toBe('just now')
  expect(coldDur(47 * 60_000)).toBe('47m')
  expect(coldDur(179 * 60_000)).toBe('179m')
  expect(coldDur(3 * HOUR)).toBe('3h')
  expect(coldDur(47 * HOUR)).toBe('47h')
  expect(coldDur(5 * 24 * HOUR)).toBe('5d')
})

test('the band shows a cold cache with its age and the re-cache cost', async ($, on) => {
  on('state.get', seed({ live: { ...LIVE, lastRefreshAt: NOW - 5 * HOUR }, prefs: DEFAULT_PREFS, now: NOW, history: null }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /cold/ }))?.text).toBe('○ cold 4h')
  expect((await ui.find({ type: 'Text', text: /next msg/ })) !== undefined).toBe(true)
})

test('/cache sums up the cache in one line', async () => {
  const live = { ...LIVE, tokens: { input: 0, output: 0, cacheRead: 2_000_000, cacheWrite: 0 } }
  const hot = cacheLine(live, NOW)
  expect(hot.startsWith('Cache hot: 59m left (1h lifetime, detected)')).toBe(true)
  expect(hot.includes('saved $')).toBe(true)
  expect(cacheSavings(live) > 1).toBe(true)
  const cold = cacheLine({ ...live, lastRefreshAt: NOW - 4 * HOUR, misses: { count: 2, usd: 1.5 } }, NOW)
  expect(cold.startsWith('Cache cold for 3h')).toBe(true)
  expect(cold.includes('2 cold starts, +$1.50')).toBe(true)
  expect(cacheLine({ ...EMPTY_LIVE }, NOW)).toBe('Cache: no request in this chat yet.')
})

test('the stats pane draws the cache lifetime as a bar', async ($, on) => {
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: NOW, tab: 'now', scanning: '', history: null }))
  const ui = await $.ui.mount({ ...pane('usage-pilot-stats'), surface: 'desktop' })
  expect((await ui.find({ text: /Prompt cache 59m of 1h left/ })) !== undefined).toBe(true)
})

test('money and token counts change their width where the rounded figure does', async () => {
  expect(usd(0.004)).toBe('<$0.01')
  expect(usd(9.994)).toBe('$9.99')
  expect(usd(9.999)).toBe('$10.0')
  expect(usd(999.96)).toBe('$1.0k')
  expect(usd(-0.5)).toBe('-$0.50')
  expect(tok(999.6)).toBe('1.0k')
  expect(tok(9_960)).toBe('10k')
  expect(tok(999_600)).toBe('1.00M')
  expect(tok(9_996_000)).toBe('10.0M')
  expect(clip('  fix   the\nlogin bug in auth.ts  ', 14)).toBe('fix the login…')
})

test('a window past its reset reads as reset until the next reading', async () => {
  const past = new Date(NOW - 1).toISOString()
  const ahead = new Date(NOW + HOUR).toISOString()
  const settled = settleLimits(
    [
      { kind: 'five_hour', percentUsed: 85, resetsAt: past },
      { kind: 'seven_day', percentUsed: 41, resetsAt: ahead },
    ],
    NOW,
  )
  expect(settled).toEqual([
    { kind: 'five_hour', percentUsed: 0, isReset: true },
    { kind: 'seven_day', percentUsed: 41, resetsAt: ahead },
  ])
  // Settled again, it stays reset; a new reading replaces it.
  expect(settleLimits(settled, NOW + HOUR / 2)[0]).toEqual({ kind: 'five_hour', percentUsed: 0, isReset: true })
  expect(statusText({ ...LIVE, rateLimits: settled }, NOW)).toBe('ctx 8% · 5h reset · 7d 41% · cache hot 59m · $2.40')
})

test('the burn rate tells when a window runs out before it resets', async () => {
  const resetsAt = new Date(NOW + 3 * HOUR).toISOString()
  const samples = [
    { t: NOW - HOUR / 2, kind: 'five_hour', pct: 40, resetsAt },
    { t: NOW, kind: 'five_hour', pct: 60, resetsAt },
  ]
  expect(burnRate(samples, 'five_hour', NOW)).toBe(40)
  // 40 points left at 40%/h: one hour, two before the reset.
  expect(runway(samples, { kind: 'five_hour', percentUsed: 60, resetsAt }, NOW)).toEqual({ etaMs: HOUR, leftMs: 3 * HOUR, rate: 40 })
  // Idle since the last reading: the pace falls with the time that passed.
  expect(burnRate(samples, 'five_hour', NOW + HOUR / 2)).toBe(20)
  expect(runway(samples, { kind: 'five_hour', percentUsed: 60, resetsAt }, NOW + HOUR / 2)).toEqual({
    etaMs: 2 * HOUR,
    leftMs: 2.5 * HOUR,
    rate: 20,
  })
  // A window that lasts is no warning, nor one with too few readings.
  expect(runway(samples, { kind: 'five_hour', percentUsed: 60, resetsAt: new Date(NOW + HOUR / 2).toISOString() }, NOW)).toBe(undefined)
  expect(burnRate(samples.slice(1), 'five_hour', NOW)).toBe(undefined)
})

test('names why the cache missed, and forecasts the month', async () => {
  expect(missCause(['effort_changed', 'ttl_expired_1h'])).toBe('the effort was changed and it expired after an hour idle')
  expect(missCause(['model_changed', 'model_changed'])).toBe('the model was switched')
  expect(missCause(['something_new'])).toBe('')
  expect(missCause(undefined)).toBe('')
  // Noon on the 18th of a 30-day month: 17.5 days gone.
  const noon = new Date(2026, 10, 18, 12).getTime()
  expect(Math.round((monthForecast(35, noon) ?? 0) * 100) / 100).toBe(60)
  expect(monthForecast(0, noon)).toBe(undefined)
  expect(monthForecast(5, new Date(2026, 10, 2, 9).getTime())).toBe(undefined)
})

const BREAKDOWN = {
  categories: [
    { id: 'system_prompt', name: 'System prompt', tokens: 4_000, kind: 'used' },
    { id: 'system_tools', name: 'System tools', tokens: 16_000, kind: 'used' },
    { id: 'mcp_tools', name: 'MCP tools', tokens: 30_000, kind: 'used' },
    { id: 'memory_files', name: 'Memory files', tokens: 12_000, kind: 'used' },
    { id: 'messages', name: 'Messages', tokens: 22_000, kind: 'used' },
    { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 50_000, kind: 'deferred' },
    { id: 'free_space', name: 'Free space', tokens: 116_000, kind: 'free' },
  ],
  totalTokens: 84_000,
  rawMaxTokens: 200_000,
  mcpTools: [
    { name: 'search', serverName: 'github', tokens: 18_000, isLoaded: true },
    { name: 'issues', serverName: 'github', tokens: 8_000, isLoaded: true },
    { name: 'query', serverName: 'postgres', tokens: 4_000, isLoaded: true },
    { name: 'send', serverName: 'slack', tokens: 9_000, isLoaded: false },
  ],
  memoryFiles: [
    { path: '/work/app/CLAUDE.md', type: 'Project', tokens: 9_000 },
    { path: '/home/me/.claude/CLAUDE.md', type: 'User', tokens: 3_000 },
  ],
  skills: { totalSkills: 12, includedSkills: 12, tokens: 1_500 },
  autoCompactThreshold: 90_000,
}

test("the context as Claude Code counts it: its parts, servers and memory files", async () => {
  const parts = contextParts(BREAKDOWN)
  expect(parts.parts.map(p => p.id)).toEqual(['mcp_tools', 'messages', 'system_tools', 'memory_files', 'system_prompt'])
  // A tool not loaded yet costs nothing.
  expect(parts.servers).toEqual([
    { name: 'github', tokens: 26_000, tools: 2, loaded: 2 },
    { name: 'postgres', tokens: 4_000, tools: 1, loaded: 1 },
    { name: 'slack', tokens: 0, tools: 1, loaded: 0 },
  ])
  expect(parts.memory[0]).toEqual({ name: 'app/CLAUDE.md', tokens: 9_000 })
  expect(parts.skills).toEqual({ count: 12, tokens: 1_500 })

  const bloat = { ...measureContext([], NOW), engine: parts }
  const advice = contextAdvice(bloat, LIVE).join('\n')
  // Opus 5.5 reads the cache at $0.20 per MTok: 30k tokens a hundred times is $0.60.
  expect(advice.includes('**MCP tools take ≈ 30k tokens of every request** (≈ $0.60 per 100 requests while cached)')).toBe(true)
  expect(advice.includes('most of it github (≈ 26k, 2 tools)')).toBe(true)
  expect(advice.includes('**Memory files take ≈ 12k tokens of every request** (the largest: app/CLAUDE.md, ≈ 9.0k)')).toBe(true)
  expect(advice.includes('This chat compacts itself in ≈ 6.0k tokens')).toBe(true)
})

test('the context tab draws the whole window, its MCP servers and memory files', async ($, on) => {
  const bloat = { ...measureContext([{ role: 'user', text: 'hello there', toolUses: [] }], NOW), engine: contextParts(BREAKDOWN) }
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: NOW, tab: 'context', scanning: '', history: null, bloat }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('usage-pilot-stats'), surface })
    const whole = (await ui.find({ type: 'Markdown', text: /The whole context/ }))?.text ?? ''
    expect(whole.includes('| MCP tools | 30k | 15.0% |')).toBe(true)
    expect(whole.includes('| **In use** | **84k** | **42.0%** |')).toBe(true)
    expect((await ui.find({ type: 'Markdown', text: /MCP server/ }))?.text?.includes('| github | 2 of 2 | 26k |')).toBe(true)
    expect((await ui.find({ type: 'Markdown', text: /Memory file \|/ }))?.text?.includes('| app/CLAUDE.md | 9.0k |')).toBe(true)
    expect((await ui.find({ type: 'Text', text: /12 skills listed .* compacts itself at ≈ 90k tokens/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Markdown', text: /Turn off the servers this chat does not need/ })) !== undefined).toBe(true)
    await ui.unmount()
  }
})

test('the turns tab lists the chat turn by turn and says where the money went', async ($, on) => {
  const turns: TurnTag[] = [
    { at: NOW - 5 * 60_000, ms: 20_000, usd: 0.1, steps: 2, hit: 0.9, label: 'what does auth.ts do', output: 800 },
    { at: NOW - 4 * 60_000, ms: 300_000, usd: 4.2, steps: 30, hit: 0.95, label: 'refactor the | whole module', output: 40_000, agentsUsd: 1.8, effort: 'high' },
    { at: NOW - 3 * 60_000, ms: 9_000, usd: 0.05, steps: 1, hit: 0.97, label: 'thanks', output: 100 },
    { at: NOW - 60_000, ms: 30_000, usd: 0.65, steps: 3, hit: 0.1, label: 'and the tests', output: 2_000, isCold: true },
  ]
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: NOW, tab: 'turns', scanning: '', history: null, turnCosts: turns }))

  const ui = await $.ui.mount({ ...pane('usage-pilot-stats'), surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^4 turns/ }))?.text).toBe(
    '4 turns in this chat · $6.80 at API prices · average $1.70 · 36 requests',
  )
  const rows = ((await ui.find({ type: 'Markdown', text: /Prompt/ }))?.text ?? '').split('\n').slice(2)
  // Newest first; a turn's subagents are in its cost; a | in a prompt does not break the table.
  expect(rows[0]?.includes('and the tests ○ | $0.65 | 3 | 2.0k | 10% | 30s')).toBe(true)
  expect(rows[2]?.includes('refactor the / whole module +sub | $6.00 | 30 | 40k | 95% | 5m 00s | high |')).toBe(true)
  const notes = (await ui.find({ type: 'Markdown', text: /most expensive/ }))?.text ?? ''
  expect(notes.includes('The 3 most expensive turns are 99% of this chat\'s cost; the top one began "refactor the | whole module" ($6.00).')).toBe(true)
  expect(notes.includes('+sub: subagents added $1.80 (26% of the chat).')).toBe(true)
  await ui.unmount()

  // A narrow pane keeps the columns that answer "which prompt, how much".
  const narrow = await $.ui.mount({ ...pane('usage-pilot-stats'), surface: 'terminal', props: { ...pane('usage-pilot-stats').props, bodyColumns: 60 } })
  expect(((await narrow.find({ type: 'Markdown', text: /Prompt/ }))?.text ?? '').startsWith('| Time | Prompt | Cost | Cache hit |')).toBe(true)
  await narrow.unmount()
})

test('the month is forecast against its budget', async ($, on) => {
  const bucket = (usd: number) => ({ req: 10, input: 0, output: 1_000, cacheRead: 0, write5m: 0, write1h: 0, usd, saved: 0 })
  const history = {
    scannedAt: NOW, files: 3, readFiles: 3,
    days: [], weeks: [], months: [], models: [], projects: [], sessions: [], hours: [], weekdays: [], dayHours: [],
    today: bucket(2), week: bucket(9), lastWeek: bucket(8), month: bucket(35), total: bucket(120),
    windows: {}, ttl1hShare: 1,
  }
  const noon = new Date(2026, 10, 18, 12).getTime()
  on('state.get', seed({ live: LIVE, prefs: DEFAULT_PREFS, now: noon, tab: 'now', scanning: '', history }))

  const ui = await $.ui.mount({ ...pane('usage-pilot-stats'), surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^At this month's pace/ }))?.text).toBe("At this month's pace it ends at ≈ $60.0 at API prices.")
  await ui.unmount()
})
