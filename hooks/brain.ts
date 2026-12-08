// The prompts this mod sends, how it reads their answers, and the advice it gives.

import type { Bloat, BloatItem, ContextParts, Devices, History, LimitSample, LimitWindow, Live } from '../types'
import { change, coldDur, dur, monthProgress, pct, shortDur, tok, usd, weekdayName, windowName, windowShort } from './fmt'
import { contextCost, ratesFor } from './pricing'

export const PREFLIGHT_SYSTEM = `You review a prompt a person is about to send to Claude Code, an agentic coding assistant that reads and edits files, runs shell commands, searches code and the web, and can start subagents.
Reply with ONLY one JSON object, no prose and no code fence, with exactly these fields:
{
  "complexity": "trivial | simple | moderate | complex | very complex",
  "effort": "low | medium | high | xhigh | max",
  "effortReason": "why, in at most 20 words",
  "plan": ["3 to 7 short steps Claude will most likely take, in order"],
  "steps": <integer 1-60: model requests the turn will take, about one per tool call plus one>,
  "outputTokens": <integer: tokens Claude will write at medium effort, thinking and code included>,
  "improved": "a clearer, more specific version of the prompt, in the SAME language as the original",
  "questions": ["0 to 3 ambiguities worth settling before sending"],
  "savings": "one concrete way to make this prompt cheaper, in at most 25 words, or an empty string"
}
Effort guide: low = a quick question, lookup, rename or one-line edit; medium = a normal single-file change or an explanation; high = a multi-file feature or debugging with an unknown cause; xhigh = a large refactor or hard algorithmic or architectural work; max = only when correctness is critical and cost does not matter.
For "improved": keep the person's intent and voice; add the scope, the files or places to look, constraints, what done looks like and how to verify it, where those are missing or implied by the conversation; remove filler; never invent facts or requirements. If the prompt is already clear, return it nearly unchanged.`

export type Analysis = {
  complexity?: string
  effort?: string
  effortReason?: string
  plan?: string[]
  steps?: number
  outputTokens?: number
  improved?: string
  questions?: string[]
  savings?: string
}

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']

/** The reply's shape, for a model that takes one: the answer then parses whatever it holds. */
export const ANALYSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['complexity', 'effort', 'effortReason', 'plan', 'steps', 'outputTokens', 'improved', 'questions', 'savings'],
  properties: {
    complexity: { type: 'string', enum: ['trivial', 'simple', 'moderate', 'complex', 'very complex'] },
    effort: { type: 'string', enum: LEVELS },
    effortReason: { type: 'string' },
    plan: { type: 'array', items: { type: 'string' } },
    steps: { type: 'integer' },
    outputTokens: { type: 'integer' },
    improved: { type: 'string' },
    questions: { type: 'array', items: { type: 'string' } },
    savings: { type: 'string' },
  },
} as const

export function parseAnalysis(text: string): Analysis | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return undefined
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  const list = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : undefined
  const num = (v: unknown, lo: number, hi: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : undefined
  const effort = str(raw.effort)?.toLowerCase()

  return {
    complexity: str(raw.complexity),
    effort: effort && LEVELS.includes(effort) ? effort : undefined,
    effortReason: str(raw.effortReason),
    plan: list(raw.plan)?.slice(0, 8),
    steps: num(raw.steps, 1, 80),
    outputTokens: num(raw.outputTokens, 50, 200_000),
    improved: str(raw.improved),
    questions: list(raw.questions)?.slice(0, 3),
    savings: str(raw.savings),
  }
}

type Message = { role: string; text: string; toolUses: readonly { tool: string }[] }

export function preflightPrompt(
  text: string,
  recent: readonly Message[],
  live: Live,
  isCold: boolean,
): string {
  const lines = recent
    .filter(m => m.text.trim() !== '' || m.toolUses.length > 0)
    .slice(-8)
    .map(m => {
      const body = m.text.replace(/\s+/g, ' ').trim().slice(0, 700)
      const tools = m.toolUses.map(t => t.tool).slice(0, 8)

      return `${m.role === 'user' ? 'User' : 'Claude'}: ${body}${tools.length ? ` [tools: ${tools.join(', ')}]` : ''}`
    })

  return [
    `Session: model ${live.model || 'unknown'}, effort ${live.effort ?? 'default'}, ` +
      `context ${live.contextTokens ?? 'unknown'} tokens, prompt cache ${isCold ? 'cold' : 'warm'}.`,
    lines.length
      ? `Recent conversation (oldest first, shortened):\n${lines.join('\n')}`
      : 'This is the first prompt of a new chat.',
    `The prompt to review:\n<<<\n${text}\n>>>`,
  ].join('\n\n')
}

export const HANDOFF_PROMPT = `Write a HANDOFF document so this work can continue in a brand-new chat that cannot see this conversation. Do not use tools. Be dense and concrete, 300 to 700 words, in Markdown, in the language the user writes in.
Use these sections:
# Handoff: <short title>
## Goal: what the user ultimately wants, in their words where possible
## Current state: what is done and verified, what is half done
## Decisions and constraints: choices made and why, the user's preferences, things NOT to do
## Files and places: paths that matter, one line each
## Commands: how to build, run and test, where known
## Next steps: numbered, most important first
## Gotchas: errors hit and how they were solved
Write only the document.`

export const KEEPALIVE_PROMPT =
  'Automated prompt-cache keep-alive, not a message from the user. Do not use tools and do not think about it. Reply with exactly: ok'

/** Percentage points per hour over the last 90 minutes of one window, when it moved. */
export function burnRate(samples: readonly LimitSample[], kind: string, now: number): number | undefined {
  const mine = samples.filter(s => s.kind === kind && s.t > now - 90 * 60_000)
  const last = mine[mine.length - 1]
  if (!last) return undefined
  const same = mine.filter(s => s.resetsAt === last.resetsAt)
  const first = same[0]
  // The reading holds until the next one: time spent idle since counts toward the span, and slows the rate.
  const span = Math.max(last.t, now) - (first?.t ?? 0)
  if (!first || span < 10 * 60_000) return undefined
  const rate = ((last.pct - first.pct) / span) * 3_600_000

  return rate > 0 ? rate : 0
}

export function ttlOf(live: Live): '5m' | '1h' {
  return live.ttlMs >= 30 * 60_000 ? '1h' : '5m'
}

/** How long before expiry the cache counts as cooling: 10 min of a 1h cache, 90 s of a 5m one. */
export function coolingMs(ttlMs: number): number {
  return ttlMs >= 30 * 60_000 ? 10 * 60_000 : 90_000
}

export function cacheState(
  live: Live,
  now: number,
): { isWarm: boolean; isCooling: boolean; leftMs: number; hasCache: boolean } {
  const hasCache = live.lastRefreshAt > 0
  // A running turn refreshes the cache with every request: it is hot throughout.
  const leftMs = !hasCache ? 0 : live.isTurnRunning ? live.ttlMs : live.lastRefreshAt + live.ttlMs - now
  const isWarm = hasCache && leftMs > 0

  return { isWarm, isCooling: isWarm && leftMs <= coolingMs(live.ttlMs), leftMs, hasCache }
}

export function tips(live: Live, hist: History | null, now: number, devices: Devices | null = null): string[] {
  const out: string[] = []
  const ttl = ttlOf(live)
  const ctx = live.contextTokens ?? 0
  const { warm, cold } = contextCost(ctx, live.model, ttl)
  const cache = cacheState(live, now)

  if ((live.contextPercent ?? 0) >= 40) {
    out.push(
      `**Context is ${pct(live.contextPercent)} full** (${tok(ctx)} tokens). Every request re-reads all of it: ` +
        `about ${usd(warm)} per request while cached and ${usd(cold)} after a cold start. ` +
        `A /handoff to a fresh chat usually pays for itself within a few turns.`,
    )
  }
  if (cache.hasCache && !cache.isWarm && ctx > 20_000) {
    out.push(
      `**The cache has expired.** Your next message re-writes ${tok(ctx)} tokens (about ${usd(cold - warm)} extra). ` +
        `If you often pause longer than ${live.ttlLabel}, turn keep-warm on.`,
    )
  }
  for (const w of live.rateLimits) {
    const short = runway(live.samples, w, now)
    if (short) {
      out.push(
        `**${windowName(w.kind)}: at this pace you hit 100% in ${dur(short.etaMs)}**, ${dur(short.leftMs - short.etaMs)} before it resets. ` +
          `Lower the effort, use a cheaper model for routine steps, or pause.`,
      )
    } else if (w.percentUsed >= 80) {
      out.push(`**${windowName(w.kind)} is at ${w.percentUsed}%.** Save the expensive work for after it resets.`)
    }
  }
  if (live.effort === 'xhigh' || live.effort === 'max') {
    out.push(
      `**Effort is ${live.effort}.** Questions, lookups and small edits do as well at medium or low and write far fewer thinking tokens. ` +
        `Start a prompt with ?? to have preflight suggest a level.`,
    )
  }
  if (live.agentsUsd > 0.5 && live.agentsUsd > live.ownUsd * 0.4) {
    out.push(
      `**Subagents cost ${usd(live.agentsUsd)}** of this session's ${usd(live.ownUsd)}. Each one starts its own context; ask for fewer, narrower ones.`,
    )
  }
  if (devices && devices.rows.length > 1) {
    for (const w of live.rateLimits) {
      const whole = devices.all.windows[w.kind]?.usd ?? 0
      const top = [...devices.rows].sort((a, b) => (b.windows[w.kind]?.usd ?? 0) - (a.windows[w.kind]?.usd ?? 0))[0]
      const part = top?.windows[w.kind]?.usd ?? 0
      if (top && !top.isThis && whole > 1 && part / whole > 0.5 && w.percentUsed >= 50) {
        out.push(
          `**${Math.round((part / whole) * 100)}% of this ${windowName(w.kind).toLowerCase()} went to ${top.name}** ` +
            `(${usd(part)} of ${usd(whole)}). The limit is shared: what runs there leaves less here.`,
        )
      }
    }
  }
  if (hist) {
    const peak = [...hist.weekdays].sort((a, b) => b.usd - a.usd)[0]
    const days30 = hist.weekdays.reduce((s, d) => s + d.usd, 0)
    if (peak && days30 > 20 && peak.usd / days30 > 0.35) {
      out.push(
        `**${Math.round((peak.usd / days30) * 100)}% of the last 30 days' spend fell on ${weekdayName(peak.label)}s.** ` +
          `Spreading heavy work over the week keeps each 5-hour window further from its limit.`,
      )
    }
    const w = hist.week
    const prompt = w.cacheRead + w.input + w.write5m + w.write1h
    const hit = prompt > 0 ? w.cacheRead / prompt : 1
    if (prompt > 1_000_000 && hit < 0.85) {
      out.push(
        `**Cache hit rate this week is ${Math.round(hit * 100)}%.** Cold starts re-write the context at ${ttl === '1h' ? '2x' : '1.25x'} the input price; ` +
          `fewer long pauses mid-task, or keep-warm, raise it.`,
      )
    }
    const top = hist.models[0]
    const all = hist.models.reduce((s, m) => s + m.usd, 0)
    if (top && all > 5 && top.usd / all > 0.85 && /Opus|Fable/.test(top.label)) {
      const cheaper = ratesFor('claude-sonnet-5-5').rates.output / ratesFor(top.label.toLowerCase().replace(/[ .]/g, '-')).rates.output
      out.push(
        `**${Math.round((top.usd / all) * 100)}% of your 30-day spend is on ${top.label}.** Sonnet 5.5 costs about ${Math.round(cheaper * 100)}% as much per token for routine work. ` +
          `Switch at the start of a chat: switching mid-chat restarts the cache.`,
      )
    }
  }
  out.push(
    'Name the files, functions or error messages in your prompt: Claude then reads less to find them.',
    'For a big task, ask for a short plan first and approve it; a wrong direction costs whole turns.',
    '/compact keeps working in the same chat with a summary; /handoff writes a portable brief you can start a fresh chat from.',
  )

  return out
}

// ------------------------------------------------------------ pace

/**
 * Where a window ends up at its reset if use keeps its average pace so far:
 * the projected percent, or undefined too early in the window to say.
 */
export function projectAtReset(
  w: { kind: string; percentUsed: number; resetsAt?: string },
  now: number,
): number | undefined {
  const length = w.kind === 'five_hour' ? 5 * 3_600_000 : w.kind.startsWith('seven_day') ? 7 * 86_400_000 : 0
  const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  if (!length || !Number.isFinite(resets)) return undefined
  const elapsed = now - (resets - length)
  if (elapsed < length * 0.08 || elapsed <= 0) return undefined

  return (w.percentUsed / elapsed) * length
}

// ------------------------------------------------------------ auto effort

export const AUTO_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const

/** The text `$.model.classify` reads to pick an effort level for one prompt. */
export function effortQuestion(prompt: string): string {
  return [
    'A person sent this request to an agentic coding assistant. Which reasoning effort does it need?',
    'low: a quick question, a lookup, a rename, a one-line or obvious edit.',
    'medium: a normal single-file change, an explanation, a short script.',
    'high: a multi-file feature, debugging with an unknown cause, careful review.',
    'xhigh: a large refactor, hard algorithmic or architectural work.',
    '',
    `Request: ${prompt.slice(0, 4_000)}`,
  ].join('\n')
}

// ------------------------------------------------------------ what fills the context

type ToolUseLike = { tool: string; input: Record<string, unknown>; text?: string }
type RowLike = { role: string; text: string; toolUses: readonly ToolUseLike[] }

const CHARS_PER_TOKEN = 3.6

export function describeInput(input: Record<string, unknown>): string {
  for (const key of ['file_path', 'path', 'notebook_path', 'url', 'pattern', 'command', 'query', 'description', 'prompt']) {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) {
      const s = v.replace(/\s+/g, ' ').trim()
      const short = key.endsWith('path') ? s.split(/[\\/]/).slice(-2).join('/') : s

      return short.length > 60 ? short.slice(0, 57) + '…' : short
    }
  }

  return ''
}

/** Estimates what the visible conversation holds, by kind and by its largest items. */
export function measureContext(rows: readonly RowLike[], now: number): Bloat {
  const kinds = new Map<string, { tokens: number; count: number }>()
  const items: BloatItem[] = []
  const add = (kind: string, chars: number, label?: string) => {
    const tokens = Math.round(chars / CHARS_PER_TOKEN)
    if (tokens <= 0) return
    const k = kinds.get(kind) ?? { tokens: 0, count: 0 }
    k.tokens += tokens
    k.count += 1
    kinds.set(kind, k)
    if (label !== undefined) items.push({ kind, tokens, label })
  }
  for (const row of rows) {
    if (row.role === 'user') add('Your messages', row.text.length)
    else add('Claude replies', row.text.length)
    for (const use of row.toolUses) {
      const label = `${use.tool}${describeInput(use.input) ? ' ' + describeInput(use.input) : ''}`
      add(`${use.tool} results`, use.text?.length ?? 0, label)
      add('Tool calls (inputs)', JSON.stringify(use.input ?? {}).length)
    }
  }
  const sorted = [...kinds.entries()].map(([kind, v]) => ({ kind, ...v })).sort((a, b) => b.tokens - a.tokens)

  return {
    at: now,
    total: sorted.reduce((s, k) => s + k.tokens, 0),
    messages: rows.length,
    kinds: sorted.slice(0, 12),
    items: items.sort((a, b) => b.tokens - a.tokens).slice(0, 10),
  }
}

/** What reading from the cache saved this chat over sending those tokens uncached. */
export function cacheSavings(live: Live): number {
  const { rates } = ratesFor(live.model)

  return Math.max(0, (live.tokens.cacheRead * (rates.input - rates.read)) / 1e6)
}

/** The cache in one line, as /cache answers it. */
export function cacheLine(live: Live, now: number): string {
  const cache = cacheState(live, now)
  const ctx = live.contextTokens ?? 0
  const { warm, cold } = contextCost(ctx, live.model, ttlOf(live))
  const life = `${live.ttlLabel} lifetime, ${live.ttlSource}`
  const state = !cache.hasCache
    ? 'Cache: no request in this chat yet'
    : live.isTurnRunning
      ? `Cache hot: a turn is running (${life})`
      : cache.isWarm
        ? `Cache ${cache.isCooling ? 'cooling' : 'hot'}: ${shortDur(cache.leftMs)} left (${life})`
        : `Cache cold for ${coldDur(-cache.leftMs)}: the next message re-writes ${tok(ctx)} tokens, +${usd(cold - warm)} (${life})`
  const saved = cacheSavings(live)
  const why = missCause(live.lastMiss?.causes)
  const misses = live.misses && live.misses.count > 0
    ? ` · ${live.misses.count} cold start${live.misses.count === 1 ? '' : 's'}, +${usd(live.misses.usd)}${why ? ` (last: ${why})` : ''}`
    : ''

  return `${state}${saved >= 0.01 ? ` · saved ${usd(saved)} so far` : ''}${misses}.`
}

// ------------------------------------------------------------ trends

/** Today against the seven days before it, and this week against the last. */
export function trendLine(hist: History): string {
  const before = hist.days.slice(1, 8)
  const average = before.reduce((s, d) => s + d.usd, 0) / Math.max(1, before.length)
  const today = change(hist.today.usd, average)
  const parts = [
    average > 0
      ? `Today ${usd(hist.today.usd)} is ${today} against the average of the 7 days before (${usd(average)} a day)`
      : `Today ${usd(hist.today.usd)}`,
    hist.lastWeek.usd > 0 ? `this week ${usd(hist.week.usd)} so far, last week ${usd(hist.lastWeek.usd)}` : '',
  ].filter(Boolean)

  return parts.join('; ') + '.'
}

/** A bucket's cache hit rate: the share of prompt tokens read from the cache. */
export function hitRate(b: { cacheRead: number; input: number; write5m: number; write1h: number }): number | undefined {
  const prompt = b.cacheRead + b.input + b.write5m + b.write1h

  return prompt > 0 ? b.cacheRead / prompt : undefined
}

// ------------------------------------------------------------ limits

/**
 * The windows as they stand at `now`: one whose reset time has passed reads as
 * reset, at 0%, until a response brings the new window's reading.
 */
export function settleLimits(limits: readonly LimitWindow[], now: number): LimitWindow[] {
  return limits.map(w => {
    const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN
    if (Number.isFinite(resets) && resets <= now) return { kind: w.kind, percentUsed: 0, isReset: true }

    return w.resetsAt === undefined
      ? { kind: w.kind, percentUsed: w.percentUsed, ...(w.isReset && w.percentUsed === 0 ? { isReset: true } : {}) }
      : { kind: w.kind, percentUsed: w.percentUsed, resetsAt: w.resetsAt }
  })
}

/** When a window reaches 100% at its burn rate, where that comes before its reset. */
export function runway(
  samples: readonly LimitSample[],
  w: LimitWindow,
  now: number,
): { etaMs: number; leftMs: number; rate: number } | undefined {
  const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  const rate = burnRate(samples, w.kind, now)
  if (!Number.isFinite(resets) || !rate || w.percentUsed >= 100) return undefined
  const etaMs = ((100 - w.percentUsed) / rate) * 3_600_000
  const leftMs = resets - now

  return etaMs < leftMs ? { etaMs, leftMs, rate } : undefined
}

// ------------------------------------------------------------ why the cache missed

const CAUSES: Record<string, string> = {
  system_prompt_changed: 'the system prompt changed',
  tools_changed: 'the tool list changed',
  model_changed: 'the model was switched',
  fast_mode_changed: 'fast mode was switched',
  cache_scope_or_ttl_changed: 'the cache lifetime changed',
  betas_changed: 'an API feature was switched',
  effort_changed: 'the effort was changed',
  thinking_mode_changed: 'the thinking setting changed',
  thinking_display_changed: 'the thinking display changed',
  auto_mode_changed: 'auto mode was switched',
  overage_changed: 'usage moved to or from extra usage',
  extra_body_changed: 'the request options changed',
  defer_loading_changed: 'tools were loaded on demand',
  messages_rewritten: 'the conversation was rewritten (a compaction or cleared tool results)',
  ttl_expired_5m: 'it expired after 5 minutes idle',
  ttl_expired_1h: 'it expired after an hour idle',
  likely_server_side: 'it was dropped on the server side',
}

/** Why the cache missed, in words, from the causes Claude Code names; empty where it names none it knows. */
export function missCause(causes: readonly string[] | undefined): string {
  const known = (causes ?? []).map(c => CAUSES[c]).filter((c): c is string => c !== undefined)

  return [...new Set(known)].slice(0, 2).join(' and ')
}

// ------------------------------------------------------------ one line

/** The live figures in one line: the terminal's status line, and what /tokens answers. */
export function statusText(live: Live, now: number): string {
  const cache = cacheState(live, now)
  const limits = live.rateLimits
    .map(w => `${windowShort(w.kind)} ${w.isReset ? 'reset' : pct(w.percentUsed)}`)
    .join(' · ')
  const warm = live.isTurnRunning && cache.hasCache
    ? 'hot'
    : cache.isWarm
      ? `${cache.isCooling ? 'cooling' : 'hot'} ${shortDur(cache.leftMs)}`
      : cache.hasCache
        ? `cold ${coldDur(-cache.leftMs)}`
        : '–'

  return `ctx ${pct(live.contextPercent)}${limits ? ' · ' + limits : ''} · cache ${warm} · ${usd(live.sessionUsd ?? live.ownUsd)}`
}

// ------------------------------------------------------------ the month

/** Where the month's spend ends at its pace so far; undefined in the month's first two days. */
export function monthForecast(spent: number, now: number): number | undefined {
  const { days, elapsed } = monthProgress(now)
  if (elapsed < 2 || spent <= 0) return undefined

  return (spent / elapsed) * days
}

// ------------------------------------------------------------ the context as Claude Code counts it

type BreakdownLike = {
  categories: readonly { id?: string; name: string; tokens: number; kind: string }[]
  totalTokens: number
  rawMaxTokens: number
  mcpTools: readonly { name: string; serverName: string; tokens: number; isLoaded: boolean }[]
  memoryFiles: readonly { path: string; tokens: number }[]
  skills?: { totalSkills: number; tokens: number }
  autoCompactThreshold?: number
}

/** /context's own breakdown, cut to what the Context tab draws. */
export function contextParts(b: BreakdownLike): ContextParts {
  const servers = new Map<string, { name: string; tokens: number; tools: number; loaded: number }>()
  for (const tool of b.mcpTools) {
    const s = servers.get(tool.serverName) ?? { name: tool.serverName, tokens: 0, tools: 0, loaded: 0 }
    s.tools += 1
    // A tool loaded on demand costs nothing until it is loaded.
    if (tool.isLoaded) {
      s.loaded += 1
      s.tokens += tool.tokens
    }
    servers.set(tool.serverName, s)
  }

  return {
    total: b.totalTokens,
    window: b.rawMaxTokens,
    parts: b.categories
      .filter(c => c.kind === 'used' && c.tokens > 0)
      .map(c => ({ id: c.id ?? c.name, name: c.name, tokens: c.tokens }))
      .sort((x, y) => y.tokens - x.tokens),
    servers: [...servers.values()].sort((x, y) => y.tokens - x.tokens || y.tools - x.tools).slice(0, 12),
    memory: b.memoryFiles
      .map(f => ({ name: f.path.split(/[\\/]/).slice(-2).join('/'), tokens: f.tokens }))
      .sort((x, y) => y.tokens - x.tokens)
      .slice(0, 8),
    ...(b.skills ? { skills: { count: b.skills.totalSkills, tokens: b.skills.tokens } } : {}),
    ...(b.autoCompactThreshold ? { autoCompactAt: b.autoCompactThreshold } : {}),
  }
}

/** What to do about a full context, from what fills it. */
export function contextAdvice(b: Bloat, live: Live): string[] {
  const out: string[] = []
  const big = b.items[0]
  if (big && big.tokens > 8_000) {
    out.push(
      `The biggest item is **${big.label.replace(/\|/g, '/')}** (≈ ${tok(big.tokens)} tokens), re-read by every later request. ` +
        'Ask for line ranges, a grep, or a summary instead of whole files and logs.',
    )
  }
  const reads = b.kinds.find(k => k.kind === 'Read results')
  if (reads && b.total > 0 && reads.tokens / b.total > 0.4) {
    out.push('File reads are most of this chat. Name the exact files and functions in your prompt so Claude reads less.')
  }
  const e = b.engine
  if (e) {
    const part = (id: string) => e.parts.find(p => p.id === id)?.tokens ?? 0
    const { rates } = ratesFor(live.model)
    const per100 = (tokens: number) => usd((tokens * rates.read * 100) / 1e6)
    const mcp = part('mcp_tools')
    const top = e.servers.find(s => s.tokens > 0)
    if (mcp >= 8_000) {
      out.push(
        `**MCP tools take ≈ ${tok(mcp)} tokens of every request** (≈ ${per100(mcp)} per 100 requests while cached)` +
          (top ? `, most of it ${top.name} (≈ ${tok(top.tokens)}, ${top.loaded} tools)` : '') +
          '. Turn off the servers this chat does not need with /mcp: a tool list that changes mid-chat restarts the cache, so do it at the start.',
      )
    }
    const memory = part('memory_files')
    if (memory >= 10_000) {
      out.push(
        `**Memory files take ≈ ${tok(memory)} tokens of every request**` +
          (e.memory[0] ? ` (the largest: ${e.memory[0].name}, ≈ ${tok(e.memory[0].tokens)})` : '') +
          '. Keep CLAUDE.md to what every task needs and move the rest to files Claude reads on demand.',
      )
    }
    if (e.autoCompactAt && e.total > 0) {
      const left = e.autoCompactAt - e.total
      if (left > 0 && left < e.autoCompactAt * 0.15) {
        out.push(
          `This chat compacts itself in ≈ ${tok(left)} tokens. A compaction re-writes the cache; a /handoff now starts the next chat small instead.`,
        )
      }
    }
  }
  if ((live.contextPercent ?? 0) >= 40) {
    out.push('With this much context, a /handoff to a fresh chat is usually cheaper than carrying on.')
  }

  return out
}
