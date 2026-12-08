# Changelog

## 1.1.0

### Added
- **Turns tab**: the chat you are in, turn by turn. How each prompt began, what it cost with its subagents, its requests, output, cache hit rate, duration and effort; cold starts are marked, and a line says where the money went.
- **The whole context** in the Context tab, as `/context` counts it: system prompt, built-in tools, MCP tools, memory files, skills and messages, the MCP servers and memory files that take the most, when the chat will compact itself, and advice from those numbers.
- **Runway warning**: a toast when a limit will run out before it resets at the pace of the last hour, with when.
- **Reset notice**: a toast when a limit window that was at least half used has reset, and a desktop notification if it was 80% used or more (setting **Notify when a limit resets**).
- **Why the cache was cold**: where Claude Code names the cause (expired, model or effort switched, tool list changed, conversation rewritten), the warning, `/cache` and the Now tab say it.
- **Month forecast** on the Now tab, against the monthly budget where one is set, and a budget warning at 80% before the one at 100%.
- `/tokens <tab>` opens the stats pane at that tab, and `/tokens` answers with the live figures in one line.
- The reply row marks a turn that began on a cold cache and shows what its subagents added. Auto effort shows how often it picked each level.

### Fixed
- **False cold starts.** A step that wrote a lot of new context (a big file read) over a small cached one was counted as a cold start and its whole write as wasted. A cold start is now what a request writes again of the prompt before it; a compaction is not one either.
- **Burn rate missing in busy chats.** Every measurement was kept, so a long turn pushed the older readings out and the rate never had its ten minutes. Readings that say nothing new are now thinned.
- A limit window kept its old percentage and "↻0m" after its reset time had passed. It now reads "reset" until the next reply brings the new window.
- The cache clock and lifetime now follow Claude Code's own reading where it gives one, so a resumed chat or a changed lifetime no longer shows a wrong timer.
- A request was priced and judged with the cache lifetime read before it ran, which was wrong for the request that revealed the lifetime.
- Limit warnings were repeated in every new session and after each reload of the same window. Each is now given once per window on a device.
- `/devices forget` with sync off claimed to forget a device. An effort picked by auto for a prompt that was never sent no longer carries to the next one.
- Amounts just under a rounding step ($9.999, 999.6 tokens) were shown too wide, and a negative amount as "<$0.01".
- Preflight could fail to read the helper's answer when a long improved prompt was cut off: it has more room now and, where the provider supports it, the answer is held to its schema.
- Resuming another chat in the same window kept the previous chat's figures.

### Changed
- What the commands answer is shown to you only and no longer enters the context.
- The expensive-turn warning counts the turn's subagents.
- The burn rate falls while you are idle instead of holding the last busy pace.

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
