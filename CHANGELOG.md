# Changelog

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
