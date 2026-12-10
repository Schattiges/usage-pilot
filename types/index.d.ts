export type LimitWindow = { kind: string; percentUsed: number; resetsAt?: string }

/** One reading of a rate-limit window, kept to work out the burn rate. */
export type LimitSample = { t: number; kind: string; pct: number; resetsAt?: string }

export type TokenCounts = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type TurnCost = TokenCounts & { usd: number; steps: number; ms: number }

export type CacheMiss = { at: number; tokens: number; extraUsd: number; idleMs: number }

export type WarmStats = { pings: number; usd: number; lastAt: number; note?: string }

export type Live = {
  model: string
  effort?: string
  contextTokens?: number
  contextWindow: number
  contextPercent?: number
  rateLimits: LimitWindow[]
  samples: LimitSample[]
  /** The engine's own session total, as /cost shows it. */
  sessionUsd?: number
  /** This mod's own count from every request it saw (main thread and subagents). */
  ownUsd: number
  tokens: TokenCounts
  steps: number
  agentsUsd: number
  agentSteps: number
  /** When the last main-thread request (or keep-warm ping) started: the cache's clock. */
  lastRefreshAt: number
  ttlMs: number
  ttlLabel: string
  ttlSource: string
  isTurnRunning: boolean
  turnStartedAt: number
  lastTurnEndAt: number
  lastTurn?: TurnCost
  lastMiss?: CacheMiss
  /** Every cold start this chat paid for: how many, and their extra cost over a cache read. */
  misses?: { count: number; usd: number }
  warm: WarmStats
  /** An effort picked in preflight, waiting for the turn of `pendingText`. */
  pendingEffort?: string
  pendingText?: string
  /** When that effort was picked: one whose prompt never ran is let go. */
  pendingAt?: number
  /** The effort this mod applies to the running turn's requests. */
  turnEffort?: string
}

export type Bucket = {
  req: number
  input: number
  output: number
  cacheRead: number
  write5m: number
  write1h: number
  usd: number
  /** What reading from the cache saved over the full input price, in USD. */
  saved: number
}

export type HistoryRow = Bucket & { key: string; label: string; last?: number }

export type History = {
  scannedAt: number
  files: number
  readFiles: number
  days: HistoryRow[]
  weeks: HistoryRow[]
  months: HistoryRow[]
  models: HistoryRow[]
  projects: HistoryRow[]
  sessions: HistoryRow[]
  hours: HistoryRow[]
  /** The last 30 days by weekday, Monday first. */
  weekdays: HistoryRow[]
  /** The last 30 days by hour of the day, 0 to 23. */
  dayHours: HistoryRow[]
  today: Bucket
  week: Bucket
  /** The week before this one. */
  lastWeek: Bucket
  month: Bucket
  total: Bucket
  windows: Record<string, Bucket>
  ttl1hShare: number
  /** The lifetime the main chat's latest cache write used (subagents left out). */
  ttlRecent?: '1h' | '5m'
  /** `transcripts` (Claude Code's own files), `ledger` (this mod's log, where there are none, as in Cowork) or `devices` (every synced device). */
  source?: string
  error?: string
}

// ------------------------------------------------------------ devices

/** One writer's usage in a device file: hour rows of [hour, model, req, in, out, read, write5m, write1h, usd x 1e6]. */
export type SyncPart = { at: number; models: string[]; rows: number[][] }

/**
 * What one device publishes to the shared place: token counts, costs, model ids
 * and the device's name. No prompts, paths or project names.
 */
export type DeviceDoc = {
  v: 1
  id: string
  name: string
  kind: string
  os: string
  /** The Usage Pilot version that wrote it. */
  app: string
  at: number
  parts: Record<string, SyncPart>
  /** The parts of writers that went quiet, folded together. */
  base?: { models: string[]; rows: number[][] }
  /** Per folded writer: the last hour its rows were folded up to. */
  folded?: Record<string, number>
  /** Set when the device was removed with /devices forget. */
  gone?: boolean
}

export type DeviceRow = {
  id: string
  name: string
  kind: string
  os: string
  isThis: boolean
  /** The last hour with a request, in ms. */
  last: number
  /** When the device last published. */
  seen: number
  today: Bucket
  /** The last 7 days. */
  week: Bucket
  /** The last 30 days. */
  month: Bucket
  total: Bucket
  /** Its spend inside each rate-limit window running now. */
  windows: Record<string, Bucket>
  /** Cost per day over the last 14 days, oldest first. */
  days: number[]
}

export type Devices = {
  at: number
  /** `off`, `folder` or `gist`. */
  target: string
  /** Where the devices meet, in words for the pane. */
  where: string
  status: 'off' | 'syncing' | 'ok' | 'error'
  error?: string
  /** When the last successful sync finished. */
  syncedAt: number
  rows: DeviceRow[]
  all: { today: Bucket; week: Bucket; month: Bucket; total: Bucket; windows: Record<string, Bucket> }
}

/** This device as the sync names it. */
export type DeviceInfo = { id: string; name: string; kind: string; os: string }

// ------------------------------------------------------------ panes

export type PreflightEstimate = {
  context: number
  steps: number
  output: number
  isCold: boolean
  model: string
}

export type Preflight = {
  id: number
  text: string
  status: 'thinking' | 'ready' | 'error'
  error?: string
  complexity?: string
  effort?: string
  effortReason?: string
  plan?: string[]
  improved?: string
  questions?: string[]
  savings?: string
  base?: PreflightEstimate
  chosenEffort: string
  helperUsd?: number
}

export type Handoff = {
  status: 'writing' | 'ready' | 'error'
  text?: string
  error?: string
  path?: string
  usd?: number
  at: number
}

/** One finished turn's cost, matched to its "Baked for …" row by duration. */
export type TurnTag = { at: number; ms: number; usd: number; steps: number; hit: number; effort?: string }

export type BloatItem = { label: string; tokens: number; kind: string }

/** What fills this chat's context, by kind and by single item. */
export type Bloat = {
  at: number
  total: number
  messages: number
  kinds: { kind: string; tokens: number; count: number }[]
  items: BloatItem[]
}

/** The project's memory: its map in CLAUDE.md and the memory folder beside it. */
export type MemoryInfo = {
  /** The project's root folder, and its name. */
  root: string
  name: string
  /** `none`: no map written yet. `unfit`: no project here to map (a home folder). */
  status: 'none' | 'ready' | 'writing' | 'error' | 'unfit'
  error?: string
  /** The memory folder and the CLAUDE.md that holds the map, both relative to the root. */
  folder: string
  file: string
  /** When the map was written. */
  at?: number
  /** The map as it stands in CLAUDE.md, and about how many tokens every request re-reads for it. */
  block?: string
  tokens: number
  /** What the last write counted: the project's files, and those its index describes. */
  files?: number
  indexed?: number
  /** What chats here came back to: files, and commands that worked. */
  topFiles: string[]
  topCommands: string[]
  /** This chat's tool calls spent looking for things, and the files it read. */
  searches: number
  reads: number
}

export type Prefs = {
  keepWarm: boolean
  preflight: string
  showBand: boolean
  /** Whether the period tabs show `device` (this one) or `all` synced devices. */
  scope: string
}

declare module 'claude-code' {
  interface PluginState {
    'usage-pilot': {
      live: Shaped<Live>
      history: Shaped<History | null>
      allHistory: Shaped<History | null>
      devices: Shaped<Devices | null>
      preflight: Shaped<Preflight | null>
      handoff: Shaped<Handoff | null>
      prefs: Shaped<Prefs>
      turnCosts: Shaped<TurnTag[]>
      bloat: Shaped<Bloat | null>
      memory: Shaped<MemoryInfo | null>
      tab: string
      now: number
      scanning: string
    }
  }
}
