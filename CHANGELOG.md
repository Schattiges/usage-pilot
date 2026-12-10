# Changelog

## 1.1.0

### Added
- **Project memory.** `/map` writes a short map of the project into `CLAUDE.md` (stack, commands, layout, key files, the files worked on most) and a `memory/` folder beside it: `index.md` (every folder, and each source file with what it defines), `tools.md` (where the tools are installed on each machine, with versions), `notes.md` (decisions and gotchas) and the latest handoff. Claude starts every chat with the map and reads the rest only when it needs it, instead of searching the project. Written from the project's own files with no model call; your own CLAUDE.md content is never touched, and `/map remove` takes the block out again.
- The map **learns from your chats**: the files read and edited most and the build and test commands that worked are counted on your machine and put into the map on the next `/map`.
- A **Memory tab** in the stats pane: the map, what it costs per request, how many searches and file reads this chat needed to find things, and buttons to write, refresh or remove the map and to have Claude write the project notes.
- Settings **Project memory** (`suggest`, `auto`, `off`) and **Project memory: folder name**. On `auto` the map is written when a project has none and refreshed once it is a week old.
- **Handoffs in the project**: where a project has a map, the latest handoff is also kept as `memory/handoff.md` and named by the map, and `/handoff-load` takes the newer of the two.
- **Recent turns** on the Now tab: the chat's last turns with cost, requests and cache hit rate.
- `/tokens` now answers with one line of where things stand (today, this chat, limits, context, cache).
- A budget **warning at 80%**, before it is reached.

### Fixed
- After **Send** in the Preflight pane, the next prompt you typed skipped its own check (in `always` mode and with `??`).
- A prompt checked with the Preflight button stayed in the prompt box after it was sent from the pane, ready to be sent twice.
- The budget warning was repeated by every chat opened that day; it is now said once per day (or month) across all chats.
- The burn rate of a limit went blank in long, busy sessions, because the readings it is worked out from were cut off too early.
- The handoff suggestion came only once per chat, even after the context was compacted and filled up again.
- An effort picked for one turn could be applied to a much later turn when the prompt it was picked for never ran; it is now dropped after 10 minutes.
- `/clear` left the context breakdown and the turn list of the old chat in the pane.
- Token counts and costs could round into "1000k" or "$1000.0" instead of the next unit.
- A failing preflight check can no longer hold a prompt back: it goes on as typed.

## 1.0.0

### Added
- **Devices.** Each device publishes its own usage to a place all of them reach, a folder your cloud drive keeps in sync or a private GitHub gist, and shows the others: a Devices tab (today, 7 and 30 days, all time, last active, a 14-day sparkline, the split of the running limit windows), the usage bar, and `/devices` with `sync`, `name` and `forget`. Only token counts, costs, model ids and the device's name are shared.
- **All devices together** in the Days, Weeks, Months, Patterns and Models tabs, with one button back to this device alone. Budgets count every synced device.
- **Patterns tab**: the last 30 days by weekday and hour of the day.
- **Trends** on the Now tab: today against the 7 days before, this week against the last.
- **What the cache saved**, per period and this month, and the cache hit rate in the period tables.
- **Monthly budget**, beside the daily one.
- **CSV export**: `/tokens export` or the Export CSV button, per day, device and model.
- Tips from the devices (a window mostly used elsewhere) and from your weekly pattern.

### Fixed
- Transcripts over 4 MiB were left out of the history, so the longest chats were missing. Transcripts are now read in pieces, whatever their size.
- History shrank when Claude Code deleted old transcripts. Their usage is now kept in an archive.
- A resumed chat with a long transcript did not start the cache timer at its last reply.
- With thousands of transcripts the history could outgrow the plugin's store and stop being saved. The oldest files are now summed up per folder, and a store that is full no longer stops the stats.
- The Days tab could skip the day the clocks go forward.
- A short session's last requests could be missing from the plugin's own log.

### Changed
- A changed transcript is read from where the last read ended, not from its start, so scans after each turn stay quick in long chats. A transcript that was cut back and rewritten is noticed and read whole.
- Cache writes are priced by the lifetime the API names on each request, not by the chat's assumed one.
- The store keeps less per file, leaving room for long histories.

## 0.4.0
- `/cache`, a bar for the cache's lifetime, what the cache saved and how many cold starts a chat paid for.

## 0.3.1
- Shows how long the cache has been cold.

## 0.3.0
- Shows when the prompt cache is hot.

## 0.2.0
- Limits, cache timer, cost per reply, stats, preflight, auto effort, context breakdown, handoff.
