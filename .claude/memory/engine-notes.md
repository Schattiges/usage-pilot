# Engine and test-kit notes

Facts found the hard way. The source of truth is the engine's type file: after a mod has loaded, `.claude-plugin/types/claude-code/index.d.ts`; before, the copy the plugin-authoring skill writes (its path is printed when the skill loads). Grep it for a name; do not read it.

## Type-check without a loaded mod

Make a folder outside the repository with `types/claude-code/index.d.ts` (a copy of the type file) and this `tsconfig.json`, then run `tsc -p <that folder>`:

```json
{ "compilerOptions": { "target": "es2023", "lib": ["es2023"], "types": [], "module": "esnext", "moduleResolution": "bundler", "strict": true, "noUncheckedIndexedAccess": true, "noEmit": true, "skipLibCheck": true, "jsx": "react", "jsxFactory": "h", "jsxFragmentFactory": "Fragment" },
  "include": ["types", "<repo>/hooks", "<repo>/types", "<repo>/tests"] }
```

No DOM lib: `console` does not type-check in tests (it runs, for a quick debug print).

## Engine facts

- `$.store` is a JSON file per plugin under the config dir, shared by all sessions on that machine, 4 MiB at most. Sessions run side by side: read-merge-write, never write a copy read at session start.
- `$.session.usage()` and `session.measure` give the engine's last reading. It is stale after a limit window resets and after a compaction, until the next request. `withUsage` in `register.tsx` corrects both.
- `session.compact` result has `tokensAfter`; its `messages` must hold at least one row.
- `$.ui.open` resolves `{ isPlaced }`; false where no surface draws panes. Commands then answer in text.
- `Input` (element) has `key`, `label`, `placeholder`, `submitLabel`, `onSubmit(value)`. No password masking.
- `$.tool.register({ name })` lists `mcp__usage-pilot__<name>`, deferred behind ToolSearch by default; serve it with `on('tool.run', { tool: 'mcp__usage-pilot__<name>' })` returning `{ result }`.
- A slash command's arguments are echoed in the chat; `CommandSpec` has no way to hide them.
- `SessionInfo.platform` is the engine's own OS. In Cowork that is the Linux machine inside the computer, not the computer.
- Cowork is recognised by `CLAUDE_CODE_ENTRYPOINT=local-agent` or `CLAUDE_CODE_USE_COWORK_PLUGINS`; the host's folders are in `CLAUDE_CODE_WORKSPACE_HOST_PATHS`. These names were read out of the CLI binary, not from documentation, and are not confirmed in a real Cowork session. Cloud sessions set `CLAUDE_CODE_REMOTE=true`.
- `$.env.get` takes string literals only (validate lists them).

## Test kit

- Tests import from `claude-code/testing`; `on(...)` in a test registers the world beneath the plugin. One hook per event per test: a second `on('ui.open')` fails the load, so `world()` takes options instead.
- A stand-in for a `$` call answers `{ value: ... }`; an event (`turn.step`, `session.compact`, `session.start`) answers its result directly.
- `mock.clock` time moves only with `clock.advance(ms)`; work queued with `later()` needs `await clock.advance(10)`.
- `mock.store(on, entries)` cannot be written from the test afterwards. To act as another session, pass `world()` a `store` Map (it then answers `store.get` / `store.set` itself).
- A mounted pane: `ui.find({ key | type | text: /re/ })`, `ui.press({ key })`, `ui.input({ key, text })` (Enter). There is no `$.store` on the test's `$`.
- State seeded through `on('state.get')` must carry the atom's current `shape` tag, or it reads as the initial value.
