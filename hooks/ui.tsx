import type { ElementTable } from 'claude-code'

import type { Bloat, Devices, Handoff, History, HistoryRow, Live, Preflight, Prefs, TurnTag } from '../types'
import {
  burnRate,
  cacheSavings,
  cacheState,
  contextAdvice,
  hitRate,
  missCause,
  monthForecast,
  projectAtReset,
  tips,
  trendLine,
  ttlOf,
} from './brain'
import { ago, clip, clock, coldDur, dur, pct, shortDur, tok, usd, weekdayName, windowName, windowShort, windowMs } from './fmt'
import { contextCost, EFFORTS, estimateTurn, modelLabel } from './pricing'

type UI = ElementTable

const levelColor = (p: number) => (p >= 90 ? 'error' : p >= 70 ? 'warning' : 'success')

/** Whether more than this device is tracked. */
const isShared = (d: Devices | null): d is Devices => d !== null && d.target !== 'off' && d.rows.length > 1

// ---------------------------------------------------------------- the band

export type BandActions = { preflight(): void; handoff(): void; stats(): void }

export function bandView(
  ui: UI,
  live: Live,
  hist: History | null,
  devices: Devices | null,
  now: number,
  columns: number,
  act: BandActions,
) {
  const { Box, Text, Button } = ui
  const cache = cacheState(live, now)
  const isNarrow = columns < 90
  // What re-writing the context costs over reading it, the price of a cold start.
  const ctxCost = contextCost(live.contextTokens ?? 0, live.model, ttlOf(live))
  const recache = ctxCost.cold - ctxCost.warm
  const limits = live.rateLimits.filter(w => w.kind === 'five_hour' || w.kind === 'seven_day' || w.kind === 'spend_limit')

  return (
    <Box flexDirection="row" flexWrap="wrap" columnGap={1} alignItems="center">
      <Text dimColor>ctx</Text>
      <Text color={levelColor(live.contextPercent ?? 0)}>{pct(live.contextPercent)}</Text>
      {limits.map(w => {
        const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN

        return (
          <Box key={`w-${w.kind}`} flexDirection="row" columnGap={1}>
            <Text dimColor>· {windowShort(w.kind)}</Text>
            <Text color={levelColor(w.percentUsed)}>{w.isReset ? 'reset' : pct(w.percentUsed)}</Text>
            {!isNarrow && Number.isFinite(resets) && resets > now && <Text dimColor>↻{shortDur(resets - now)}</Text>}
          </Box>
        )
      })}
      <Text dimColor>· cache</Text>
      {live.isTurnRunning && cache.hasCache ? (
        <Text color="success" bold>● hot</Text>
      ) : cache.isWarm ? (
        <Text color={cache.isCooling ? 'warning' : 'success'} bold>
          {`${cache.isCooling ? '◐ cooling' : '● hot'} ${shortDur(cache.leftMs)}`}
        </Text>
      ) : (
        <Text color={cache.hasCache ? 'error' : 'subtle'}>{cache.hasCache ? `○ cold ${coldDur(-cache.leftMs)}` : '–'}</Text>
      )}
      {!isNarrow && cache.hasCache && <Text dimColor>{`/${live.ttlLabel}`}</Text>}
      {!isNarrow && cache.hasCache && !cache.isWarm && !live.isTurnRunning && recache > 0.01 && (
        <Text dimColor>{`(next msg +${usd(recache)})`}</Text>
      )}
      {live.warm.pings > 0 && !isNarrow && <Text dimColor>(kept {live.warm.pings}x)</Text>}
      <Text dimColor>· session {usd(live.sessionUsd ?? live.ownUsd)}</Text>
      {hist && !isNarrow && <Text dimColor>· today {usd(hist.today.usd)}</Text>}
      {isShared(devices) && !isNarrow && (
        <Text dimColor>{`· ${devices.rows.length} devices ${usd(devices.all.today.usd)}`}</Text>
      )}
      <Button key="band-preflight" label="Preflight" plain onPress={() => act.preflight()} />
      <Button key="band-handoff" label="Handoff" plain onPress={() => act.handoff()} />
      <Button key="band-stats" label="Stats" plain onPress={() => act.stats()} />
    </Box>
  )
}

// ---------------------------------------------------------------- stats pane

export type StatsActions = {
  setTab(tab: string): void
  rescan(): void
  toggleWarm(): void
  cyclePreflight(): void
  handoff(): void
  measure(): void
  sync(): void
  toggleScope(): void
  exportCsv(): void
}

export type StatsData = {
  live: Live
  hist: History | null
  /** Every synced device folded together; null while only this device is tracked. */
  allHist: History | null
  devices: Devices | null
  tab: string
  now: number
  /** The pane's width in character cells. */
  columns: number
  prefs: Prefs
  scanning: string
  dailyBudget: number
  monthlyBudget: number
  keepWarmMinutes: number
  bloat: Bloat | null
  /** This chat's finished turns, oldest first. */
  turns: readonly TurnTag[]
}

const TABS: readonly (readonly [string, string])[] = [
  ['now', 'Now'],
  ['context', 'Context'],
  ['turns', 'Turns'],
  ['devices', 'Devices'],
  ['days', 'Days'],
  ['weeks', 'Weeks'],
  ['months', 'Months'],
  ['patterns', 'Patterns'],
  ['models', 'Models'],
  ['projects', 'Projects'],
  ['sessions', 'Sessions'],
  ['tips', 'Tips'],
]

/** Every tab's key, in the order drawn: what /tokens takes as its argument. */
export const TAB_KEYS: readonly string[] = TABS.map(([key]) => key)

/** The tabs that can show every device together. */
const SCOPED = new Set(['days', 'weeks', 'months', 'patterns', 'models'])
/** The tabs that draw from the scanned history. */
const FROM_HISTORY = new Set([...SCOPED, 'projects', 'sessions'])

const BARS = '▁▂▃▄▅▆▇█'

function bar(value: number, max: number, width = 10): string {
  if (max <= 0) return ''
  const n = Math.round((value / max) * width)

  return '█'.repeat(n) + '░'.repeat(Math.max(0, width - n))
}

function spark(values: readonly number[]): string {
  const max = Math.max(0, ...values)
  if (max <= 0) return ''

  return values.map(v => (v <= 0 ? '·' : (BARS[Math.min(7, Math.floor((v / max) * 7.99))] ?? '█'))).join('')
}

const hit = (r: HistoryRow) => {
  const rate = hitRate(r)

  return rate === undefined ? '–' : `${Math.round(rate * 100)}%`
}

function periodTable(rows: readonly HistoryRow[], first: string): string {
  const max = Math.max(0, ...rows.map(r => r.usd))
  const head = `| ${first} | Requests | New input | Output | Cache read | Cache hit | Cost | |\n|---|--:|--:|--:|--:|--:|--:|---|`
  const lines = rows.map(
    r =>
      `| ${r.label} | ${r.req || '·'} | ${tok(r.input + r.write5m + r.write1h)} | ${tok(r.output)} | ${tok(r.cacheRead)} | ${hit(r)} | ${r.usd ? usd(r.usd) : '·'} | ${bar(r.usd, max)} |`,
  )
  const sum = rows.reduce(
    (s, r) => ({ req: s.req + r.req, usd: s.usd + r.usd, output: s.output + r.output, saved: s.saved + r.saved }),
    { req: 0, usd: 0, output: 0, saved: 0 },
  )

  return [
    head,
    ...lines,
    `| **Total** | **${sum.req}** | | **${tok(sum.output)}** | | | **${usd(sum.usd)}** | |`,
    '',
    sum.saved >= 0.01 ? `The prompt cache saved ≈ ${usd(sum.saved)} over these rows.` : '',
  ].join('\n')
}

function modelTable(rows: readonly HistoryRow[]): string {
  const all = rows.reduce((s, r) => s + r.usd, 0)
  const head = '| Model | Requests | Output | Cache hit | Cost | Share |\n|---|--:|--:|--:|--:|---|'
  const lines = rows.map(
    r =>
      `| ${r.label} | ${r.req} | ${tok(r.output)} | ${hit(r)} | ${usd(r.usd)} | ${bar(r.usd, all)} ${all > 0 ? Math.round((r.usd / all) * 100) : 0}% |`,
  )

  return [head, ...lines].join('\n')
}

function listTable(rows: readonly HistoryRow[], first: string, withLast: boolean): string {
  const max = Math.max(0, ...rows.map(r => r.usd))
  const head = withLast
    ? `| ${first} | Last active | Requests | Cost | |\n|---|---|--:|--:|---|`
    : `| ${first} | Requests | Output | Cost | |\n|---|--:|--:|--:|---|`
  const lines = rows.map(r =>
    withLast
      ? `| ${r.label} | ${r.last ? `${new Date(r.last).toLocaleDateString()} ${clock(r.last)}` : '–'} | ${r.req} | ${usd(r.usd)} | ${bar(r.usd, max)} |`
      : `| ${r.label} | ${r.req} | ${tok(r.output)} | ${usd(r.usd)} | ${bar(r.usd, max)} |`,
  )

  return [head, ...lines].join('\n')
}

const cellText = (text: string) => text.replace(/\|/g, '/')

export function statsView(ui: UI, d: StatsData, act: StatsActions) {
  const { Box, Text, Button, Markdown } = ui
  const shared = isShared(d.devices)
  const isAll = shared && d.prefs.scope === 'all' && d.allHist !== null
  // The period tabs fold every device or this one; projects and chats are this device's own.
  const hist = isAll && SCOPED.has(d.tab) ? d.allHist : d.hist

  return (
    <Box flexDirection="column" rowGap={1}>
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        {TABS.map(([key, label]) => (
          <Button
            key={`tab-${key}`}
            label={label}
            variant={d.tab === key ? 'primary' : 'secondary'}
            onPress={() => act.setTab(key)}
          />
        ))}
      </Box>
      {shared && SCOPED.has(d.tab) && (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1} alignItems="center">
          <Text dimColor>{isAll ? `All ${d.devices?.rows.length ?? 0} devices together.` : 'This device only.'}</Text>
          <Button
            key="scope"
            label={isAll ? 'Show this device' : 'Show all devices'}
            plain
            onPress={() => act.toggleScope()}
          />
        </Box>
      )}
      {d.tab === 'now' && nowView(ui, d, act)}
      {d.tab === 'devices' && devicesView(ui, d, act)}
      {d.tab === 'days' && hist && (
        <Box flexDirection="column" rowGap={1}>
          <Markdown text={periodTable(hist.days, 'Day')} />
          <Text bold>Last 24 hours, by hour (cost)</Text>
          <Text mono>{spark(hist.hours.map(h => h.usd)) || '(no requests in the last 24 hours)'}</Text>
          <Text dimColor mono>{`${hist.hours[0]?.label ?? ''}h${' '.repeat(Math.max(0, hist.hours.length - 6))}now`}</Text>
        </Box>
      )}
      {d.tab === 'weeks' && hist && <Markdown text={periodTable(hist.weeks, 'Week')} />}
      {d.tab === 'months' && hist && <Markdown text={periodTable(hist.months, 'Month')} />}
      {d.tab === 'patterns' && hist && patternsView(ui, hist)}
      {d.tab === 'models' && hist && (
        <Box flexDirection="column" rowGap={1}>
          <Text dimColor>Last 30 days</Text>
          <Markdown text={hist.models.length ? modelTable(hist.models) : 'No requests in the last 30 days.'} />
        </Box>
      )}
      {d.tab === 'projects' && hist && (
        <Box flexDirection="column" rowGap={1}>
          <Text dimColor>Last 30 days on this device, by working folder</Text>
          <Markdown text={hist.projects.length ? listTable(hist.projects, 'Project', false) : 'No requests in the last 30 days.'} />
        </Box>
      )}
      {d.tab === 'sessions' && hist && (
        <Box flexDirection="column" rowGap={1}>
          <Text dimColor>Most expensive chats on this device, last 30 days</Text>
          <Markdown text={hist.sessions.length ? listTable(hist.sessions, 'Chat', true) : 'No requests in the last 30 days.'} />
        </Box>
      )}
      {d.tab === 'context' && contextView(ui, d, act)}
      {d.tab === 'turns' && turnsView(ui, d)}
      {d.tab === 'tips' && <Markdown text={tips(d.live, d.hist, d.now, d.devices).map(t => `- ${t}`).join('\n')} />}
      {FROM_HISTORY.has(d.tab) && !hist && <Text dimColor>Reading your transcripts…</Text>}
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Button key="rescan" label={d.scanning ? 'Scanning…' : 'Rescan transcripts'} onPress={() => act.rescan()} />
        <Button key="warm" label={`Keep-warm: ${d.prefs.keepWarm ? 'on' : 'off'}`} onPress={() => act.toggleWarm()} />
        <Button key="pf-mode" label={`Preflight: ${d.prefs.preflight}`} onPress={() => act.cyclePreflight()} />
        <Button key="handoff" label="Handoff…" onPress={() => act.handoff()} />
        <Button key="export" label="Export CSV" onPress={() => act.exportCsv()} />
      </Box>
      <Text dimColor>
        {`Costs are estimates: API list prices for the tokens used (a subscription is billed flat). ` +
          (d.hist
            ? d.hist.source === 'ledger'
              ? `No Claude Code transcripts here (Cowork keeps its own), so history is this mod's own log, updated ${clock(d.hist.scannedAt)}.`
              : `History from ${d.hist.files} transcript file${d.hist.files === 1 ? '' : 's'}, scanned ${clock(d.hist.scannedAt)}${d.scanning ? ` · ${d.scanning}` : ''}.`
            : d.scanning || 'History not scanned yet.')}
      </Text>
    </Box>
  )
}

// ---------------------------------------------------------------- devices tab

function devicesView(ui: UI, d: StatsData, act: StatsActions) {
  const { Box, Text, Button, Markdown } = ui
  const dev = d.devices
  if (!dev) return <Text dimColor>{d.scanning || 'Reading this device…'}</Text>
  const isOff = dev.target === 'off'
  const whole = dev.all.month.usd
  // A narrow pane keeps the columns that answer "which device, how much".
  const isNarrow = d.columns < 100
  const head = isNarrow
    ? '| Device | Today | 30 days | Last active | Share |\n|---|--:|--:|---|---|'
    : '| Device | Today | 7 days | 30 days | All time | Last active | 14 days | Share of 30 days |\n|---|--:|--:|--:|--:|---|---|---|'
  const lines = dev.rows.map(r => {
    const name = `${r.isThis ? '**' : ''}${cellText(r.name)}${r.isThis ? '** (this device)' : ''}${r.os ? ` · ${r.os}` : ''}`
    const last = r.last ? ago(d.now - r.last) : '–'
    const share = `${bar(r.month.usd, whole, isNarrow ? 6 : 10)} ${whole > 0 ? Math.round((r.month.usd / whole) * 100) : 0}%`

    return isNarrow
      ? `| ${name} | ${usd(r.today.usd)} | ${usd(r.month.usd)} | ${last} | ${share} |`
      : `| ${name} | ${usd(r.today.usd)} | ${usd(r.week.usd)} | ${usd(r.month.usd)} | ${usd(r.total.usd)} | ${last} | ${spark(r.days) || '–'} | ${share} |`
  })
  const total =
    dev.rows.length <= 1
      ? []
      : isNarrow
        ? [`| **All devices** | **${usd(dev.all.today.usd)}** | **${usd(dev.all.month.usd)}** | | |`]
        : [`| **All devices** | **${usd(dev.all.today.usd)}** | **${usd(dev.all.week.usd)}** | **${usd(dev.all.month.usd)}** | **${usd(dev.all.total.usd)}** | | | |`]
  const windows = d.live.rateLimits
    .filter(w => (dev.all.windows[w.kind]?.usd ?? 0) > 0 && dev.rows.length > 1)
    .map(w => {
      const all = dev.all.windows[w.kind]?.usd ?? 0
      const each = dev.rows
        .filter(r => (r.windows[w.kind]?.usd ?? 0) > 0)
        .map(r => `${cellText(r.name)} ${usd(r.windows[w.kind]?.usd)} (${Math.round(((r.windows[w.kind]?.usd ?? 0) / all) * 100)}%)`)
        .join(' · ')

      return `- **${windowName(w.kind)}** at ${w.percentUsed}%: ${each}`
    })
  const state =
    dev.status === 'error'
      ? `Device sync failed: ${dev.error ?? 'unknown'}.`
      : isOff
        ? 'Device sync is off: only this device is shown.'
        : dev.status === 'syncing'
          ? 'Syncing…'
          : `Synced ${dev.syncedAt ? clock(dev.syncedAt) : 'not yet'} through ${dev.where}.`

  return (
    <Box flexDirection="column" rowGap={1}>
      <Text color={dev.status === 'error' ? 'error' : undefined} dimColor={dev.status !== 'error'}>
        {state}
      </Text>
      <Markdown text={[head, ...lines, ...total].join('\n')} />
      {windows.length > 0 && <Markdown text={['Where the running limit windows went (API prices):', ...windows].join('\n')} />}
      {isOff && (
        <Markdown
          text={[
            'To see every device you use Claude Code on, set **one** of these in the plugin settings (`/config`), the same on each device:',
            '- **Sync folder**: a folder your cloud drive already keeps in sync (iCloud Drive, OneDrive, Dropbox, Google Drive, Syncthing).',
            '- **GitHub token**: a token with the Gists permission. Usage Pilot keeps the files in a private gist of your account and finds it again on every device.',
            '',
            'Only token counts, costs, model ids and the device name are shared: no prompts, paths or project names.',
          ].join('\n')}
        />
      )}
      {!isOff && (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="dev-sync" label={dev.status === 'syncing' ? 'Syncing…' : 'Sync now'} onPress={() => act.sync()} />
        </Box>
      )}
      <Text dimColor>
        {'/devices name <name> renames this device · /devices forget <name> removes one that is gone · /devices sync syncs now.'}
      </Text>
    </Box>
  )
}

// ---------------------------------------------------------------- patterns tab

function patternsView(ui: UI, hist: History) {
  const { Box, Text, Markdown } = ui
  const all = hist.weekdays.reduce((s, r) => s + r.usd, 0)
  if (all <= 0) return <Text dimColor>No requests in the last 30 days.</Text>
  const max = Math.max(0, ...hist.weekdays.map(r => r.usd))
  const table =
    '| Weekday | Requests | Output | Cost | |\n|---|--:|--:|--:|---|\n' +
    hist.weekdays
      .map(r => `| ${r.label} | ${r.req || '·'} | ${tok(r.output)} | ${r.usd ? usd(r.usd) : '·'} | ${bar(r.usd, max)} ${Math.round((r.usd / all) * 100)}% |`)
      .join('\n')
  const day = [...hist.weekdays].sort((a, b) => b.usd - a.usd)[0]
  // The three hours in a row that hold the most spend.
  let best = 0
  let bestAt = 0
  for (let h = 0; h < 24; h++) {
    const sum = [0, 1, 2].reduce((s, i) => s + (hist.dayHours[(h + i) % 24]?.usd ?? 0), 0)
    if (sum > best) {
      best = sum
      bestAt = h
    }
  }

  return (
    <Box flexDirection="column" rowGap={1}>
      <Text dimColor>When you use Claude, over the last 30 days</Text>
      <Markdown text={table} />
      <Text bold>By hour of the day (cost)</Text>
      <Text mono>{spark(hist.dayHours.map(h => h.usd))}</Text>
      <Text dimColor mono>{'0h    6h    12h   18h  23h'}</Text>
      <Text>
        {`Busiest: ${weekdayName(day?.label ?? '')}s (${Math.round(((day?.usd ?? 0) / all) * 100)}% of the spend) and ` +
          `${bestAt}h to ${(bestAt + 3) % 24}h (${Math.round((best / all) * 100)}%).`}
      </Text>
    </Box>
  )
}

function nowView(ui: UI, d: StatsData, act: StatsActions) {
  const { Box, Text, Progress, Button } = ui
  const { live, hist, now } = d
  const ttl = ttlOf(live)
  const ctx = live.contextTokens ?? 0
  const cost = contextCost(ctx, live.model, ttl)
  const cache = cacheState(live, now)
  const keepWarmUntil = live.lastRefreshAt + live.ttlMs + d.keepWarmMinutes * 60_000
  // With devices synced, a budget counts all of them.
  const everywhere = isShared(d.devices) ? d.allHist : null
  const spentToday = (everywhere ?? hist)?.today.usd ?? 0
  const spentMonth = (everywhere ?? hist)?.month.usd ?? 0
  const forecast = monthForecast(spentMonth, now)
  const picks = Object.entries(live.autoEffort ?? {}).sort((a, b) => b[1] - a[1])
  const autoLine =
    picks.length > 0 ? `Auto effort picked ${picks.map(([level, n]) => `${level} ${n}x`).join(' · ')} in this chat.` : ''

  return (
    <Box flexDirection="column" rowGap={1}>
      <Text bold>Usage limits</Text>
      {live.rateLimits.length === 0 && (
        <Text dimColor>No limit reading yet: it arrives with the first reply on a Pro, Max, Team or Enterprise plan.</Text>
      )}
      {live.rateLimits.map(w => {
        const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN
        const left = Number.isFinite(resets) ? resets - now : undefined
        const rate = burnRate(live.samples, w.kind, now)
        const spent = isShared(d.devices) ? d.devices.all.windows[w.kind] : hist?.windows[w.kind]
        const eta = rate && rate > 0 ? ((100 - w.percentUsed) / rate) * 3_600_000 : undefined
        const pace =
          rate === undefined
            ? 'Burn rate: needs a few more readings.'
            : rate === 0
              ? 'Burn rate: flat over the last hour.'
              : `Burn rate ≈ ${rate.toFixed(1)}%/h → ` +
                (eta !== undefined && left !== undefined && eta < left
                  ? `reaches 100% at ${clock(now + eta)}, ${dur(left - eta)} before the reset.`
                  : 'stays under the limit until it resets.')

        if (w.isReset) {
          return (
            <Box key={`lim-${w.kind}`} flexDirection="column">
              <Progress label={windowName(w.kind)} value={0} valueText="reset · a fresh window is open" color="success" />
              <Text dimColor>Its new reading arrives with the next reply.</Text>
            </Box>
          )
        }

        return (
          <Box key={`lim-${w.kind}`} flexDirection="column">
            <Progress
              label={windowName(w.kind)}
              value={Math.min(1, Math.max(0, w.percentUsed / 100))}
              valueText={`${w.percentUsed}% used · ${Math.max(0, Math.round((100 - w.percentUsed) * 10) / 10)}% left`}
              color={levelColor(w.percentUsed)}
            />
            <Text dimColor>
              {(left !== undefined ? `Resets ${clock(resets)} (in ${dur(left)}). ` : '') + pace}
            </Text>
            <Text dimColor>
              {projectionLine(w, now)}
            </Text>
            {spent && windowMs(w.kind) !== undefined && (
              <Text dimColor>
                {`Claude Code in this window${isShared(d.devices) ? `, ${d.devices.rows.length} devices` : ''}: ${usd(spent.usd)} at API prices, ${spent.req} requests` +
                  (w.percentUsed >= 1 ? ` (≈ ${usd(spent.usd / w.percentUsed)} per 1%, claude.ai and Cowork share it)` : '') +
                  '.'}
              </Text>
            )}
          </Box>
        )
      })}

      <Text bold>This chat</Text>
      <Progress
        label="Context window"
        value={live.contextWindow > 0 ? Math.min(1, ctx / live.contextWindow) : 0}
        valueText={`${tok(ctx)} of ${tok(live.contextWindow)} (${pct(live.contextPercent)})`}
        color={levelColor(live.contextPercent ?? 0)}
      />
      <Text dimColor>
        {`Every request re-reads it: ≈ ${usd(cost.warm)} while cached, ${usd(cost.cold)} after a cold start` +
          (live.model ? ` (${modelLabel(live.model)} prices).` : '.')}
      </Text>
      {cache.hasCache && (
        <Progress
          label="Prompt cache"
          value={cache.isWarm ? Math.min(1, Math.max(0, cache.leftMs / live.ttlMs)) : 0}
          valueText={
            cache.isWarm ? `${shortDur(cache.leftMs)} of ${live.ttlLabel} left` : `cold for ${coldDur(-cache.leftMs)}`
          }
          color={!cache.isWarm ? 'error' : cache.isCooling ? 'warning' : 'success'}
        />
      )}
      {cache.isWarm ? (
        <Text color={cache.isCooling ? 'warning' : 'success'}>
          {`${cache.isCooling ? '◐ Cache cooling' : '● Cache hot'}: expires in ${dur(cache.leftMs)} at ${clock(now + cache.leftMs)} (${live.ttlLabel} lifetime, ${live.ttlSource}).`}
        </Text>
      ) : cache.hasCache ? (
        <Text color="warning">
          {`○ Cache cold for ${coldDur(-cache.leftMs)}: your next message re-writes ≈ ${tok(ctx)} tokens (+${usd(cost.cold - cost.warm)}).`}
        </Text>
      ) : (
        <Text dimColor>○ No request in this chat yet.</Text>
      )}
      <Text dimColor>
        {`Keep-warm ${d.prefs.keepWarm ? `on, for up to ${d.keepWarmMinutes} min past the lifetime` : 'off'}` +
          (live.warm.pings ? ` · ${live.warm.pings} pings, ${usd(live.warm.usd)}` : '') +
          (d.prefs.keepWarm && cache.hasCache && now < keepWarmUntil ? ` · until ${clock(keepWarmUntil)}` : '') +
          ` · one ping ≈ ${usd(cost.warm)} vs a cold restart ≈ ${usd(cost.cold)}` +
          (live.warm.note ? ` · ${live.warm.note}` : '')}
      </Text>
      <Text>
        {`Session ${usd(live.sessionUsd ?? live.ownUsd)} · ${live.steps} requests · in ${tok(live.tokens.input)} · out ${tok(live.tokens.output)} · ` +
          `cache read ${tok(live.tokens.cacheRead)} · cache write ${tok(live.tokens.cacheWrite)}`}
      </Text>
      {cacheSavings(live) >= 0.01 && (
        <Text color="success">
          {`The cache saved ≈ ${usd(cacheSavings(live))} in this chat: ${tok(live.tokens.cacheRead)} tokens read at the cache price instead of the full input price.`}
        </Text>
      )}
      {live.misses && live.misses.count > 0 && (
        <Text color="warning">
          {`Cold starts in this chat: ${live.misses.count}, ≈ ${usd(live.misses.usd)} extra in all.`}
        </Text>
      )}
      {live.agentSteps > 0 && (
        <Text dimColor>{`Subagents: ${usd(live.agentsUsd)} over ${live.agentSteps} requests.`}</Text>
      )}
      {live.lastTurn && (
        <Text dimColor>
          {`Last turn: ${usd(live.lastTurn.usd)} · ${live.lastTurn.steps} requests · ${dur(live.lastTurn.ms)} · out ${tok(live.lastTurn.output)}`}
        </Text>
      )}
      {live.lastMiss && (
        <Text color="warning">
          {`Last cold start ${clock(live.lastMiss.at)}: re-wrote ${tok(live.lastMiss.tokens)} tokens ` +
            (missCause(live.lastMiss.causes)
              ? `because ${missCause(live.lastMiss.causes)}`
              : live.lastMiss.idleMs > live.ttlMs
                ? `after ${dur(live.lastMiss.idleMs)} idle`
                : 'mid-chat (a model or effort switch, a compaction or a changed system prompt)') +
            ` (≈ ${usd(live.lastMiss.extraUsd)} extra).`}
        </Text>
      )}
      <Text dimColor>
        {`Model ${live.model ? modelLabel(live.model) : 'not known yet'} · effort ${live.effort ?? 'default'}` +
          (live.pendingEffort ? ` · next turn at ${live.pendingEffort}` : '')}
      </Text>
      {autoLine && <Text dimColor>{autoLine}</Text>}

      <Text bold>Totals</Text>
      {hist ? (
        <Text>
          {`Today ${usd(hist.today.usd)} · this week ${usd(hist.week.usd)} · this month ${usd(hist.month.usd)} · all time ${usd(hist.total.usd)}`}
        </Text>
      ) : (
        <Text dimColor>{d.scanning || 'Reading your transcripts…'}</Text>
      )}
      {hist && hist.total.req > 0 && <Text dimColor>{trendLine(hist)}</Text>}
      {everywhere && isShared(d.devices) && (
        <Text>
          {`All ${d.devices.rows.length} devices: today ${usd(everywhere.today.usd)} · this week ${usd(everywhere.week.usd)} · this month ${usd(everywhere.month.usd)} · all time ${usd(everywhere.total.usd)}`}
        </Text>
      )}
      {hist && d.dailyBudget > 0 && (
        <Progress
          label={isShared(d.devices) ? 'Daily budget, all devices' : 'Daily budget'}
          value={Math.min(1, spentToday / d.dailyBudget)}
          valueText={`${usd(spentToday)} of ${usd(d.dailyBudget)}`}
          color={levelColor((spentToday / d.dailyBudget) * 100)}
        />
      )}
      {hist && d.monthlyBudget > 0 && (
        <Progress
          label={isShared(d.devices) ? 'Monthly budget, all devices' : 'Monthly budget'}
          value={Math.min(1, spentMonth / d.monthlyBudget)}
          valueText={`${usd(spentMonth)} of ${usd(d.monthlyBudget)}`}
          color={levelColor((spentMonth / d.monthlyBudget) * 100)}
        />
      )}
      {hist && forecast !== undefined && (
        <Text
          color={d.monthlyBudget > 0 && forecast > d.monthlyBudget ? 'warning' : undefined}
          dimColor={!(d.monthlyBudget > 0 && forecast > d.monthlyBudget)}
        >
          {`At this month's pace it ends at ≈ ${usd(forecast)}` +
            (isShared(d.devices) ? ' across your devices' : '') +
            (d.monthlyBudget > 0
              ? forecast > d.monthlyBudget
                ? `, ${usd(forecast - d.monthlyBudget)} over the ${usd(d.monthlyBudget)} budget.`
                : `, inside the ${usd(d.monthlyBudget)} budget.`
              : ' at API prices.')}
        </Text>
      )}
      {hist && (
        <Text dimColor>
          {`Today: ${hist.today.req} requests, out ${tok(hist.today.output)}, cache read ${tok(hist.today.cacheRead)}, cache write ${tok(hist.today.write5m + hist.today.write1h)}.`}
        </Text>
      )}
      {hist && hist.month.saved >= 0.01 && (
        <Text color="success">
          {`The cache saved ≈ ${usd(hist.month.saved)} this month` +
            (hitRate(hist.month) !== undefined ? ` (${Math.round((hitRate(hist.month) ?? 0) * 100)}% of prompt tokens read from it).` : '.')}
        </Text>
      )}
      <Box flexDirection="row" columnGap={1}>
        <Button key="tips" label="Show tips" plain onPress={() => act.setTab('tips')} />
      </Box>
    </Box>
  )
}

// ---------------------------------------------------------------- preflight pane

export type PreflightActions = {
  send(which: 'mine' | 'improved'): void
  edit(which: 'mine' | 'improved'): void
  setEffort(level: string): void
  cancel(): void
  retry(): void
}

export function preflightView(ui: UI, p: Preflight, live: Live, now: number, act: PreflightActions) {
  const { Box, Text, Button, Select, Progress, Markdown } = ui
  const ttl = ttlOf(live)
  const current = live.effort ?? 'default'
  const chosen = p.chosenEffort === 'keep' ? (live.effort ?? 'medium') : p.chosenEffort
  const est = p.base ? estimateTurn(p.base, chosen, ttl) : undefined
  const five = live.rateLimits.find(w => w.kind === 'five_hour')
  const cache = cacheState(live, now)
  const changesEffort = p.chosenEffort !== 'keep' && p.chosenEffort !== live.effort
  const cold = contextCost(live.contextTokens ?? 0, live.model, ttl)

  return (
    <Box flexDirection="column" rowGap={1}>
      <Text dimColor>Your prompt</Text>
      <Text>{p.text.length > 600 ? p.text.slice(0, 600) + '…' : p.text}</Text>
      {p.status === 'thinking' && <Progress label="Checking effort, plan, cost and a clearer prompt…" />}
      {p.status === 'error' && <Text color="error">{`Preflight failed: ${p.error ?? 'no answer'}. You can still send as written.`}</Text>}
      {p.status === 'ready' && (
        <Box flexDirection="column" rowGap={1}>
          <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            <Text bold>Suggested effort:</Text>
            <Text bold color={p.effort === 'low' ? 'success' : p.effort === 'max' || p.effort === 'xhigh' ? 'warning' : 'text'}>
              {(p.effort ?? 'medium').toUpperCase()}
            </Text>
            <Text dimColor>{`(now ${current}${p.complexity ? ` · ${p.complexity} task` : ''})`}</Text>
          </Box>
          {p.effortReason && <Text dimColor>{p.effortReason}</Text>}
          {p.plan && p.plan.length > 0 && (
            <Markdown text={'**What Claude will likely do**\n' + p.plan.map((s, i) => `${i + 1}. ${s}`).join('\n')} />
          )}
          {est && (
            <Box flexDirection="column">
              <Text bold>{`Estimated cost at ${chosen}: ≈ ${usd(est.usd)} (${usd(est.low)}–${usd(est.high)})`}</Text>
              <Text dimColor>
                {`≈ ${est.steps} requests · ≈ ${tok(est.output)} tokens written · context ${tok(p.base?.context)}` +
                  (cache.isWarm
                    ? ` · cache hot (${shortDur(cache.leftMs)} left)`
                    : cache.hasCache
                      ? ` · cache cold: +${usd(cold.cold - cold.warm)} to re-write it`
                      : '') +
                  (five && five.percentUsed > 0 ? ` · 5-hour limit now ${five.percentUsed}%` : '')}
              </Text>
            </Box>
          )}
          {p.savings && <Text color="suggestion">{`Cheaper: ${p.savings}`}</Text>}
          {p.questions && p.questions.length > 0 && (
            <Markdown text={'**Worth settling first**\n' + p.questions.map(q => `- ${q}`).join('\n')} />
          )}
          {p.improved && (
            <Box flexDirection="column" borderStyle="round" paddingX={1}>
              <Text dimColor>Improved prompt</Text>
              <Text>{p.improved}</Text>
            </Box>
          )}
        </Box>
      )}
      <Select
        key="pf-effort"
        label="Effort for this send"
        value={p.chosenEffort}
        options={[
          { value: 'keep', label: `Keep session's (${current})` },
          ...EFFORTS.map(level => ({ value: level, label: level === p.effort ? `${level} (suggested)` : level })),
        ]}
        onSelect={value => act.setEffort(value)}
      />
      {changesEffort && (
        <Text dimColor>
          {`Applies to this turn only. On models without per-message effort a change restarts the cache once (≈ ${usd(cold.cold)}).`}
        </Text>
      )}
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        {p.improved && (
          <Button key="pf-send-improved" label="Send improved" variant="primary" onPress={() => act.send('improved')} />
        )}
        <Button
          key="pf-send-mine"
          label="Send mine"
          variant={p.improved ? 'secondary' : 'primary'}
          onPress={() => act.send('mine')}
        />
        {p.improved && <Button key="pf-edit-improved" label="Edit improved" onPress={() => act.edit('improved')} />}
        <Button key="pf-edit-mine" label="Edit mine" onPress={() => act.edit('mine')} />
        {p.status === 'error' && <Button key="pf-retry" label="Retry" onPress={() => act.retry()} />}
        <Button key="pf-cancel" label="Cancel" role="dismiss" onPress={() => act.cancel()} />
      </Box>
      {p.helperUsd !== undefined && <Text dimColor>{`This check cost ${usd(p.helperUsd)}.`}</Text>}
    </Box>
  )
}

// ---------------------------------------------------------------- handoff pane

export type HandoffActions = {
  continueFresh(): void
  copy(): void
  insert(): void
  regenerate(): void
  close(): void
}

export function handoffView(ui: UI, doc: Handoff, act: HandoffActions) {
  const { Box, Text, Button, Progress, Markdown } = ui

  return (
    <Box flexDirection="column" rowGap={1}>
      {doc.status === 'writing' && <Progress label="Writing the handoff from this chat (reads the cached context)…" />}
      {doc.status === 'error' && <Text color="error">{`Handoff failed: ${doc.error ?? 'no answer'}`}</Text>}
      {doc.status === 'ready' && (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="ho-fresh" label="Continue in a fresh chat" variant="primary" onPress={() => act.continueFresh()} />
          <Button key="ho-copy" label="Copy" onPress={() => act.copy()} />
          <Button key="ho-insert" label="Put in prompt" onPress={() => act.insert()} />
          <Button key="ho-again" label="Write again" onPress={() => act.regenerate()} />
          <Button key="ho-close" label="Close" role="dismiss" onPress={() => act.close()} />
        </Box>
      )}
      {doc.status === 'ready' && (
        <Text dimColor>
          {`Continue in a fresh chat clears this context (/clear) and puts the handoff in the prompt for you to send.` +
            (doc.path ? ` Saved to ${doc.path}.` : '') +
            (doc.usd !== undefined ? ` Writing it cost ${usd(doc.usd)}.` : '')}
        </Text>
      )}
      {doc.text && <Markdown text={doc.text} />}
      {doc.status === 'error' && (
        <Box flexDirection="row" columnGap={1}>
          <Button key="ho-again" label="Try again" onPress={() => act.regenerate()} />
          <Button key="ho-close" label="Close" role="dismiss" onPress={() => act.close()} />
        </Box>
      )}
    </Box>
  )
}

function projectionLine(w: { kind: string; percentUsed: number; resetsAt?: string }, now: number): string {
  const at = projectAtReset(w, now)
  if (at === undefined) return 'Pace forecast: too early in this window.'
  const shown = Math.round(at)

  return shown >= 100
    ? `At this window's average pace you would run out before it resets (≈ ${shown}%).`
    : `At this window's average pace you end at ≈ ${shown}% when it resets.`
}

// ---------------------------------------------------------------- context tab

function contextView(ui: UI, d: StatsData, act: StatsActions) {
  const { Box, Text, Button, Markdown } = ui
  const b = d.bloat
  const ctx = d.live.contextTokens ?? 0
  if (!b) {
    return (
      <Box flexDirection="column" rowGap={1}>
        <Text dimColor>Measuring what fills this chat…</Text>
        <Button key="ctx-measure" label="Measure now" onPress={() => act.measure()} />
      </Box>
    )
  }
  const max = Math.max(0, ...b.kinds.map(k => k.tokens))
  const fixed = Math.max(0, ctx - b.total)
  const e = b.engine
  const kinds =
    '| In the conversation | Items | ≈ Tokens | |\n|---|--:|--:|---|\n' +
    b.kinds.map(k => `| ${k.kind} | ${k.count} | ${tok(k.tokens)} | ${bar(k.tokens, max)} |`).join('\n') +
    (ctx > 0 && !e ? `\n| System prompt, tools, memory | | ≈ ${tok(fixed)} | |` : '')
  const items =
    '| Largest single items | ≈ Tokens |\n|---|--:|\n' +
    b.items.map(i => `| ${cellText(i.label)} | ${tok(i.tokens)} |`).join('\n')
  // The whole window as /context counts it: what a request carries before the conversation even starts.
  const partMax = Math.max(0, ...(e?.parts.map(p => p.tokens) ?? []))
  const whole = e
    ? '| The whole context | Tokens | Of the window | |\n|---|--:|--:|---|\n' +
      e.parts
        .map(
          p =>
            `| ${cellText(p.name)} | ${tok(p.tokens)} | ${e.window > 0 ? `${((p.tokens / e.window) * 100).toFixed(1)}%` : '–'} | ${bar(p.tokens, partMax)} |`,
        )
        .join('\n') +
      `\n| **In use** | **${tok(e.total)}** | **${e.window > 0 ? `${((e.total / e.window) * 100).toFixed(1)}%` : '–'}** | |`
    : ''
  const servers = e?.servers.filter(x => x.tools > 0) ?? []
  const serverTable =
    servers.length > 0
      ? '| MCP server | Tools loaded | Tokens |\n|---|--:|--:|\n' +
        servers.map(x => `| ${cellText(x.name)} | ${x.loaded} of ${x.tools} | ${x.tokens ? tok(x.tokens) : '·'} |`).join('\n')
      : ''
  const memoryTable =
    e && e.memory.length > 0
      ? '| Memory file | Tokens |\n|---|--:|\n' + e.memory.map(x => `| ${cellText(x.name)} | ${tok(x.tokens)} |`).join('\n')
      : ''
  const advice = contextAdvice(b, d.live)

  return (
    <Box flexDirection="column" rowGap={1}>
      {whole && <Markdown text={whole} />}
      {e && (
        <Text dimColor>
          {'As /context counts it' +
            (e.skills ? ` · ${e.skills.count} skills listed (≈ ${tok(e.skills.tokens)} tokens)` : '') +
            (e.autoCompactAt ? ` · the chat compacts itself at ≈ ${tok(e.autoCompactAt)} tokens` : '') +
            '.'}
        </Text>
      )}
      {serverTable && <Markdown text={serverTable} />}
      {memoryTable && <Markdown text={memoryTable} />}
      <Markdown text={kinds} />
      <Text dimColor>{`Estimated from ${b.messages} messages (about 3.6 characters per token), measured ${clock(b.at)}.`}</Text>
      {b.items.length > 0 && <Markdown text={items} />}
      {advice.length > 0 && <Markdown text={advice.map(a => `- ${a}`).join('\n')} />}
      <Button key="ctx-measure" label="Measure again" onPress={() => act.measure()} />
    </Box>
  )
}

// ---------------------------------------------------------------- turns tab

/** This chat, turn by turn: what each prompt cost and why. */
function turnsView(ui: UI, d: StatsData) {
  const { Box, Text, Markdown } = ui
  const turns = d.turns
  if (turns.length === 0) {
    return <Text dimColor>No finished turn in this chat yet. Each prompt you send is listed here with what it cost.</Text>
  }
  const whole = (t: TurnTag) => t.usd + (t.agentsUsd ?? 0)
  const isNarrow = d.columns < 100
  const shown = turns.slice(-30).reverse()
  const max = Math.max(0, ...shown.map(whole))
  const mark = (t: TurnTag) => (t.isCold ? ' ○' : '') + (t.agentsUsd ? ' +sub' : '')
  const name = (t: TurnTag) => cellText(clip(t.label ?? '', isNarrow ? 28 : 48)) || '–'
  const head = isNarrow
    ? '| Time | Prompt | Cost | Cache hit |\n|---|---|--:|--:|'
    : '| Time | Prompt | Cost | Requests | Output | Cache hit | Took | Effort | |\n|---|---|--:|--:|--:|--:|--:|---|---|'
  const lines = shown.map(t =>
    isNarrow
      ? `| ${clock(t.at)} | ${name(t)}${mark(t)} | ${usd(whole(t))} | ${Math.round(t.hit * 100)}% |`
      : `| ${clock(t.at)} | ${name(t)}${mark(t)} | ${usd(whole(t))} | ${t.steps} | ${t.output === undefined ? '–' : tok(t.output)} | ${Math.round(t.hit * 100)}% | ${dur(t.ms)} | ${t.effort ?? '·'} | ${bar(whole(t), max, 8)} |`,
  )
  const total = turns.reduce((s, t) => s + whole(t), 0)
  const sorted = [...turns].sort((a, b) => whole(b) - whole(a))
  const top = sorted.slice(0, Math.min(3, sorted.length))
  const topShare = total > 0 ? top.reduce((s, t) => s + whole(t), 0) / total : 0
  const cold = turns.filter(t => t.isCold).length
  const agents = turns.reduce((s, t) => s + (t.agentsUsd ?? 0), 0)
  const first = sorted[0]
  const notes = [
    turns.length > 3 && first && topShare >= 0.5
      ? `The ${top.length} most expensive turns are ${Math.round(topShare * 100)}% of this chat's cost` +
        (first.label ? `; the top one began "${clip(first.label, 40)}" (${usd(whole(first))}).` : '.')
      : '',
    cold > 0 ? `○ ${cold} turn${cold === 1 ? '' : 's'} began on a cold cache and re-wrote the context.` : '',
    agents >= 0.01 ? `+sub: subagents added ${usd(agents)} (${Math.round((agents / Math.max(total, 1e-9)) * 100)}% of the chat).` : '',
  ].filter(Boolean)

  return (
    <Box flexDirection="column" rowGap={1}>
      <Text>
        {`${turns.length} turn${turns.length === 1 ? '' : 's'} in this chat · ${usd(total)} at API prices · ` +
          `average ${usd(total / turns.length)} · ${turns.reduce((s, t) => s + t.steps, 0)} requests`}
      </Text>
      <Markdown text={[head, ...lines].join('\n')} />
      {turns.length > shown.length && <Text dimColor>{`The latest ${shown.length} of ${turns.length} turns, newest first.`}</Text>}
      {notes.length > 0 && <Markdown text={notes.map(n => `- ${n}`).join('\n')} />}
    </Box>
  )
}
