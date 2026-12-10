# Usage Pilot

A plugin for Claude Code and Cowork for using Claude more efficiently. It shows what your tokens cost and how much of your limits is left, on this device and on every other device you use, Cowork and cloud sessions included; tells you whether the prompt cache is warm and keeps it warm; checks or auto-picks the effort before you send; shows what fills your context; and hands a long chat off to a fresh one.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-pilot --marketplace Schattiges/usage-pilot
```

Answer `y` to add the marketplace, then pick the user scope. From a shell instead:

```
claude plugin install usage-pilot --marketplace Schattiges/usage-pilot
```

**Claude desktop app (Code tab)**: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `Schattiges/usage-pilot`, then **Add plugin**.

**Cowork**: add it the way you add any plugin there: from the marketplace `Schattiges/usage-pilot` where the app offers **Add marketplace**, or as a plugin file, which is this folder zipped with `.claude-plugin/` at its top and named `usage-pilot.plugin`:

```bash
zip -r ../usage-pilot.plugin . -x '.git/*' '.claude/*'
```

See [Cowork](#cowork) for what differs there.

**From a local folder** (development): `claude --plugin-dir <folder>`, or add the folder to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json` so every session loads it.

## What it does

**Usage bar above the prompt.** One row with context fill, your 5-hour and weekly limits and when they reset, a prompt-cache light: "● hot 47m" (green), "◐ cooling 6m" (amber, the last 10 minutes of a 1h cache or 90 s of a 5m one), "○ cold 47m" (red, with what your next message costs to re-cache), the session's cost, today's cost and, with devices synced, what all of them used today. It has Preflight, Handoff and Stats buttons. In a terminal the same figures show in the status line.

**Cost under every reply.** Next to "Baked for 1m 4s": what that turn cost at API prices, how many requests it took, its cache hit rate, and the effort if this plugin changed it.

**Token stats** (`/tokens` or the Stats button):
- **Now**: each limit with a burn rate, when it hits 100% at that rate and where you end at the window's average pace; a bar for the prompt cache's lifetime, what the cache saved this chat and how many cold starts it paid for; context fill and what each request re-reads; this session's tokens and cost; today against your 7-day average and this week against the last; daily and monthly budgets.
- **Context**: what fills this chat by kind (file reads, command output, your messages, replies), the largest single items, and what to do about them.
- **Devices**: what each of your devices used today, over 7 and 30 days and in all, when it was last active, a 14-day sparkline, and how the running limit windows split between them. See [Devices](#devices).
- **Days / Weeks / Months**: requests, new input, output, cache read, cache hit rate and cost per period, plus a 24-hour sparkline and what the cache saved.
- **Patterns**: the last 30 days by weekday and by hour of the day, and when you are busiest.
- **Models / Projects / Sessions**: the last 30 days by model (with cache hit rate), by working folder, and the most expensive chats.
- **Tips**: advice from your own numbers.

History comes from Claude Code's transcripts (`~/.claude/projects`), so it covers sessions from before you installed the plugin. Transcripts of any size are read, only where they grew since the last look. Claude Code deletes old transcripts after a while; their usage is kept, so your months and totals stay whole. With many thousands of transcripts the oldest are summed up per folder, so the totals stay exact while the per-chat detail of old chats goes. Where there are no transcripts, as in Cowork, history comes from the plugin's own log of every request it has seen.

**Preflight.** Start a prompt with `??`, press Preflight with a draft in the prompt box, or run `/preflight <prompt>`. A cheap model (Haiku by default, a fraction of a cent) reads the prompt and the recent conversation, then shows:
- the suggested **effort** (low to max) and why,
- **what Claude will likely do**, step by step,
- an **estimated cost** range at the effort you pick, with the cache state,
- an **improved prompt**, questions worth settling first, and one way to make it cheaper.

Because the check itself calls a model, the pane first says about what it costs and waits for **Check it** (turn the question off with the setting *Ask before a preflight check or a handoff is sent*).

Then **Send improved**, **Send mine**, **Edit improved**, **Edit mine** or **Cancel**, optionally with an effort for that one turn.

**Preflight modes** (setting or the stats pane's button): `prefix` checks prompts that start with `??`; `always` checks every prompt (start one with `!!` to skip); **`auto`** opens no pane: the cheap model picks the effort for each prompt, it applies to that turn, and a toast says which; `off` leaves only the button and `/preflight`.

**Handoff** (`/handoff [focus]` or the Handoff button). It first says about what writing it costs and waits for **Write it**. Then a fork of this chat writes a dense brief: goal, state, decisions, files, commands, next steps, gotchas. The fork reads the cached context, so it is cheap. **Continue in a fresh chat** clears the context and puts the brief in the prompt; **Copy** and **Put in prompt** do what they say. Briefs are saved under `~/.claude/handoffs/`; `/handoff-load` brings back the folder's latest in a new chat, and a new chat in that folder is told once that one is waiting. Past 60% context (configurable) it suggests a handoff.

**Keep-warm** (`/keepwarm on`). While you are idle it sends a tiny cache-read ping shortly before the prompt cache expires, so your next message does not re-write the whole context. It stops after a set time idle. The stats pane compares one ping with a cold restart.

**Cache lifetime** is learned from this chat's own requests as soon as one writes the cache; before that from your latest main-chat transcript (subagents, which always write 5-minute caches, are left out). A resumed chat starts the timer at its last reply, so a cache that is still hot shows hot.

**Stale readings.** Claude Code learns your limits and context size from its last request. After a limit window resets, the bar shows 0% for it until the next request brings the new figure, not the old one; after a compaction it shows the context that is left at once.

**Warnings**: the cache about to cool while you are idle (with what a cold restart would cost), a turn over $1, limits past 75% and 90%, a limit that reset, a cold cache that re-wrote a big context, the daily or monthly budget reached.

**Export.** `/tokens export` (or **Export CSV** in the stats pane) writes your usage per day, device and model to `~/.claude/usage-pilot/usage-<date>.csv`: date, device, device id, model, requests, the four token counts and the cost.

## Devices

Your limits are shared by every device you use Claude on, but each device only knows its own usage: until they are linked, each shows different totals, its own. Turn on device sync and each one shows them all: the **Devices** tab, the usage bar, budgets that count every device, and an **all devices** view of the Days, Weeks, Months, Patterns and Models tabs (one button switches back to this device alone).

Each device writes one small file of its own and reads the others'. Nothing else is needed: no server, no account. Pick **one** way and give it to every device. Three places take it, whichever the app you are in has:

- the field on the **Devices** tab: paste the token or the folder and press Enter,
- `/devices link <token or folder>`,
- the plugin's settings (`/config` or the plugin's options), which come first where both are set.

It syncs at once and says how many other devices it found.

**A shared folder.** Set **Device sync: shared folder** to a folder your cloud drive already keeps in sync, for example `~/OneDrive/usage-pilot`, `~/Library/Mobile Documents/com~apple~CloudDocs/usage-pilot` (iCloud Drive), a Dropbox or Google Drive folder, or one Syncthing shares. The folder is made if it is missing.

**A GitHub token.** Where the devices share no folder, set **Device sync: GitHub token** to a token that may read and write gists:

1. On github.com open **Settings → Developer settings → Personal access tokens → Fine-grained tokens** and generate a token.
2. Under **Account permissions** set **Gists** to **Read and write**. It needs no repository access.
3. Paste the same token into the setting on each device.

The first device makes a private gist named "Usage Pilot device sync"; the others find it from the token alone. A token set in the plugin's settings is kept in your system's secure storage; one pasted in the Devices tab or given to `/devices link` is kept in the plugin's own store on that device, as plain text, and `/devices link` shows it in that chat. Give the token no permission but Gists.

The token works everywhere: every computer, Cowork and cloud sessions. A folder works on computers only. A folder wins where both are set, except in Cowork, which cannot reach it and uses the token. A device publishes a few minutes after its usage changes and looks for the others' news every quarter hour; **Sync now** or `/devices sync` does both at once.

| Command | What it does |
|---|---|
| `/devices` | Open the Devices tab and answer with today's usage per device |
| `/devices sync` | Sync now |
| `/devices link <token or folder>` | Set where the devices meet, on this device, and sync |
| `/devices unlink` | Take that back: this device stops publishing and reading |
| `/devices name <name>` | Rename this device (the default is the computer's name) |
| `/devices forget <name>` | Remove a device you no longer use |

**What is shared**: token counts, costs, model ids, the device's name and operating system, by hour. **What is not**: prompts, replies, file names, paths, project names. The files hold nothing that is not in the stats pane's numbers, and they stay in your own folder or your own GitHub account.

A device is told apart by what the machine calls itself (its machine id on Linux, its computer name on Windows) and your home folder, so reinstalling the plugin keeps it one device; where the system gives neither, as on most Macs, an id is drawn once and kept. Two Windows machines with the same computer name and the same user folder would count as one: rename one of them in Windows. Cloud sessions run on machines that last one session; all of them count as one device, "Cloud sessions", and each publishes right after a turn and once more when it ends. A cloud session forgets a token pasted into it when it ends: set it in the plugin's settings there.

## Cowork

Cowork runs in a machine of its own inside your computer. That changes three things:

- **Cowork is a device of its own.** It shows as "Cowork" beside the computer it runs on, one per computer, so you see what Cowork used and what Claude Code used there. The computers are told apart by the home folder of the folders you gave Cowork; `/devices name <name>` names one.
- **Use the GitHub token.** Cowork's machine cannot reach your cloud drive, so a sync folder does not work there. Paste the token into the field on the Devices tab. A folder set for the computer can stay: Cowork leaves it alone and uses the token.
- **History is the plugin's own log.** Cowork keeps no Claude Code transcripts, so the stats count from the day the plugin was added, from every request it saw. Tasks that run side by side all add to it.

You can also just ask: "how much have I used today?" Claude reads the numbers from the plugin and answers. Where the app draws no pane, `/tokens` answers with the numbers as text.

## Commands

| Command | What it does |
|---|---|
| `/tokens` | Open the stats pane |
| `/tokens export` | Write usage per day, device and model to a CSV file |
| `/devices [sync \| link <token or folder> \| unlink \| name <name> \| forget <name>]` | What each device used; sync, link, rename or remove one |
| `/preflight [prompt]` | Check a prompt (or the draft in the prompt box) |
| `/handoff [focus]` | Write a handoff |
| `/handoff-load` | Put this folder's latest handoff in the prompt |
| `/cache` | One line: is the cache hot, how long is left or how long it has been cold, what a cold start costs, what the cache has saved |
| `/keepwarm [on\|off]` | Turn keep-warm on or off |

## Settings

In `/config` or the plugin's options: whether a preflight check or a handoff asks before it calls a model, cache lifetime (`auto`, `5m`, `1h`), keep-warm and how long it runs, the cooling warning, preflight mode (`prefix`, `always`, `auto`, `off`), the helper model, the expensive-turn warning, a daily and a monthly budget, the handoff threshold, whether the usage bar shows, and device sync (the shared folder or the GitHub token, and this device's name). The Keep-warm and Preflight buttons in the stats pane apply at once.

## Privacy

Usage Pilot runs inside Claude Code or Cowork on your machine and sends nothing anywhere by itself.

- It reads Claude Code's transcripts for the usage figures the API reported. It keeps sums per hour, model, folder and chat in its own store under your Claude Code configuration folder.
- Preflight, auto effort, handoff and keep-warm call Claude through your own session, as any prompt does.
- Device sync is off until you give it a folder or a token. It then writes the file described under [Devices](#devices) to that folder, or to a private gist through `api.github.com`, the only host the plugin talks to.

## Good to know

- **Costs are estimates**: API list prices for the tokens used, counted on your machine. A Pro or Max plan is billed flat; the numbers show which work is expensive and help you stay under your limits. They are not a bill.
- Limits are the API's own readings, the same as `/usage`. claude.ai and Cowork share them, so "≈ per 1%" is a rough guide; it gets closer with every device you sync.
- Estimates are estimates: the helper guesses steps and output, and the cost range is wide on purpose.
- An effort picked in Preflight or by `auto` applies to one turn. On models without per-message effort a change restarts the cache once; if it does, the cold-start warning says so and what it cost.
- Keep-warm pings count toward usage like any request, at the cache-read price.
- Commands answer with one short line, so the plugin adds almost nothing to your context.
- Prices are in `hooks/pricing.ts`. A model the table does not know is priced as the current model of its family.

## Development

```
claude plugin validate .
claude plugin test .
```

The hooks module is `hooks/register.tsx` (the wiring: state, events, commands, drawing). Beside it: `scan.ts` reads transcripts and builds the history, `sync.ts` is device sync, `brain.ts` the prompts, cache state and advice, `pricing.ts` the prices and estimates, `ui.tsx` the panes, `fmt.ts` formatting. `types/index.d.ts` is the state contract. See [CHANGELOG.md](CHANGELOG.md) for what changed.

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
