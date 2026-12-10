# Usage Pilot: notes for Claude

A Claude Code / Cowork plugin that is one hooks module ("mod"). No build step, no dependencies.

Read this file (`.claude/CLAUDE.md`, loaded as project context) and `.claude/memory/handoff.md` first. Together they replace a tour of the repository: open a source file only when the task touches it, and grep before reading a whole file (`register.tsx` is ~1700 lines, `ui.tsx` ~850).

## Map

| File | What it holds |
|---|---|
| `hooks/register.tsx` | The wiring: options, state atoms, every `on(...)` hook, commands, the `Actions` built in `session.start` |
| `hooks/sync.ts` | Device sync: device identity (`identify`), the device file (`nextDoc`, `asDoc`), folder and gist transport, the device views |
| `hooks/scan.ts` | Reads transcripts into hour rows; the scan cache, archives, `summarize`, `merger` |
| `hooks/brain.ts` | Prompts for the helper model, cache state, tips, `usageReport`, `cacheLine` |
| `hooks/ui.tsx` | All drawing: band, stats pane and its tabs, preflight and handoff panes |
| `hooks/pricing.ts`, `hooks/fmt.ts`, `hooks/state.ts` | Prices and estimates; formatting; initial state |
| `types/index.d.ts` | The state contract: every `$.state` value is declared here |
| `.claude-plugin/plugin.json` | Manifest and `userConfig` options (keep `version` and `VERSION` in `register.tsx` in step) |
| `tests/*.test.ts(x)` | Run by the engine itself; `devices.test.tsx` has `world()`, a whole fake machine |

## Check a change

```bash
claude plugin validate .
```

```bash
claude plugin test .
```

Type-check: `tsconfig.json` extends `.claude-plugin/types/tsconfig.json`, which exists only once an engine has loaded the mod. In a fresh checkout follow `.claude/memory/engine-notes.md` ("Type-check without a loaded mod").

## Rules of this codebase

- User-facing text is English, plain, one sentence per fact. Comments say why, not what.
- A stored value whose fields change gets a new `shape` tag on its atom (and in `SHAPES` in `tests/usage-pilot.test.tsx`).
- Anything that calls a model on the person's behalf (preflight, handoff) asks first unless `confirmCalls` is off. Auto effort and keep-warm are opt-in and do not ask.
- Device files carry token counts, costs, model ids and the device name only. Never paths, prompts or project names.
- Every behaviour change gets a test, a `CHANGELOG.md` entry and, where a person would notice, a README line.
- Work on the branch the session names; no pull request unless asked.

## Memory

- `.claude/memory/engine-notes.md`: facts about the plugin API and the test kit that took effort to find. Check it before grepping the engine's type file (14,000 lines); add to it when you learn one.
- `.claude/memory/handoff.md`: where the work stands and what comes next. Rewrite it (do not append a diary) at the end of any session that changed the repository, when there is something the next session must know.

The plugin-authoring skill's `reference.md` and the artifact, docs and Drive tools are not needed for ordinary work here: do not load them unless the task is about them.
