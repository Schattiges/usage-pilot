# Usage Pilot

A Claude Code plugin for using Claude more efficiently. It shows what your tokens cost and how much of your limits is left, on this device and on every other device you use; tells you whether the prompt cache is warm and keeps it warm; checks or auto-picks the effort before you send; shows what fills your context; writes each project a map that Claude starts every chat with, so it stops searching for files and tools; and hands a long chat off to a fresh one.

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

**From a local folder** (development): `claude --plugin-dir <folder>`, or add the folder to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json` so every session loads it.

## What it does

**Usage bar above the prompt.** One row with context fill, your 5-hour and weekly limits and when they reset, a prompt-cache light: "● hot 47m" (green), "◐ cooling 6m" (amber, the last 10 minutes of a 1h cache or 90 s of a 5m one), "○ cold 47m" (red, with what your next message costs to re-cache), the session's cost, today's cost and, with devices synced, what all of them used today. It has Preflight, Handoff and Stats buttons. In a terminal the same figures show in the status line.

**Cost under every reply.** Next to "Baked for 1m 4s": what that turn cost at API prices, how many requests it took, its cache hit rate, and the effort if this plugin changed it.

**Token stats** (`/tokens` or the Stats button):
- **Now**: each limit with a burn rate, when it hits 100% at that rate and where you end at the window's average pace; a bar for the prompt cache's lifetime, what the cache saved this chat and how many cold starts it paid for; context fill and what each request re-reads; this session's tokens and cost, and the chat's recent turns one by one (cost, requests, cache hit rate); today against your 7-day average and this week against the last; daily and monthly budgets.
- **Context**: what fills this chat by kind (file reads, command output, your messages, replies), the largest single items, and what to do about them.
- **Memory**: this project's map, what it costs per request, how often this chat searched and read to find things, and what chats here worked on most. See [Project memory](#project-memory).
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

Then **Send improved**, **Send mine**, **Edit improved**, **Edit mine** or **Cancel**, optionally with an effort for that one turn.

**Preflight modes** (setting or the stats pane's button): `prefix` checks prompts that start with `??`; `always` checks every prompt (start one with `!!` to skip); **`auto`** opens no pane: the cheap model picks the effort for each prompt, it applies to that turn, and a toast says which; `off` leaves only the button and `/preflight`.

**Handoff** (`/handoff [focus]` or the Handoff button). A fork of this chat writes a dense brief: goal, state, decisions, files, commands, next steps, gotchas. The fork reads the cached context, so it is cheap. **Continue in a fresh chat** clears the context and puts the brief in the prompt; **Copy** and **Put in prompt** do what they say. Briefs are saved under `~/.claude/handoffs/`, and in a project with a map also as `memory/handoff.md`, which the map points to, so the next chat (on any machine that has the project) knows where the last one stopped; `/handoff-load` brings back the folder's latest in a new chat. Past 60% context (configurable) it suggests a handoff.

**Keep-warm** (`/keepwarm on`). While you are idle it sends a tiny cache-read ping shortly before the prompt cache expires, so your next message does not re-write the whole context. It stops after a set time idle. The stats pane compares one ping with a cold restart.

**Cache lifetime** is learned from this chat's own requests as soon as one writes the cache; before that from your latest main-chat transcript (subagents, which always write 5-minute caches, are left out). A resumed chat starts the timer at its last reply, so a cache that is still hot shows hot.

**Warnings**: the cache about to cool while you are idle (with what a cold restart would cost), a turn over $1, limits past 75% and 90%, a limit that reset, a cold cache that re-wrote a big context, a daily or monthly budget at 80% and when it is reached (each said once per day or month, not by every chat).

**Export.** `/tokens export` (or **Export CSV** in the stats pane) writes your usage per day, device and model to `~/.claude/usage-pilot/usage-<date>.csv`: date, device, device id, model, requests, the four token counts and the cost.

## Devices

Your limits are shared by every device you use Claude on, but each device only knows its own usage. Turn on device sync and each one shows them all: the **Devices** tab, the usage bar, budgets that count every device, and an **all devices** view of the Days, Weeks, Months, Patterns and Models tabs (one button switches back to this device alone).

Each device writes one small file of its own and reads the others'. Nothing else is needed: no server, no account. Pick **one** way and set it on every device, in `/config` or the plugin's options:

**A shared folder.** Set **Device sync: shared folder** to a folder your cloud drive already keeps in sync, for example `~/OneDrive/usage-pilot`, `~/Library/Mobile Documents/com~apple~CloudDocs/usage-pilot` (iCloud Drive), a Dropbox or Google Drive folder, or one Syncthing shares. The folder is made if it is missing.

**A GitHub token.** Where the devices share no folder, set **Device sync: GitHub token** to a token that may read and write gists:

1. On github.com open **Settings → Developer settings → Personal access tokens → Fine-grained tokens** and generate a token.
2. Under **Account permissions** set **Gists** to **Read and write**. It needs no repository access.
3. Paste the same token into the setting on each device.

The first device makes a private gist named "Usage Pilot device sync"; the others find it from the token alone. The token is kept in your system's secure storage.

A folder wins where both are set. A device publishes a few minutes after its usage changes and looks for the others' news every quarter hour; **Sync now** or `/devices sync` does both at once.

| Command | What it does |
|---|---|
| `/devices` | Open the Devices tab and answer with today's usage per device |
| `/devices sync` | Sync now |
| `/devices name <name>` | Rename this device (the default is the computer's name) |
| `/devices forget <name>` | Remove a device you no longer use |

**What is shared**: token counts, costs, model ids, the device's name and operating system, by hour. **What is not**: prompts, replies, file names, paths, project names. The files hold nothing that is not in the stats pane's numbers, and they stay in your own folder or your own GitHub account.

A device is told apart by what the machine calls itself (its machine id on Linux, its computer name on Windows) and your home folder, so reinstalling the plugin keeps it one device; where the system gives neither, as on most Macs, an id is drawn once and kept. Two Windows machines with the same computer name and the same user folder would count as one: rename one of them in Windows. Cloud sessions run on machines that last one session; all of them count as one device, "Cloud sessions", and each publishes right after a turn and once more when it ends.

## Project memory

Every new chat starts knowing nothing about your project, so Claude spends its first requests listing folders, searching and opening files to find out what a short note could have told it. And every one of those results stays in the context and is re-read by each later request.

`/map` writes that note. It reads the project's own files (no model call, so it costs no tokens to write) and produces:

| File | What it holds | When Claude reads it |
|---|---|---|
| a block in `CLAUDE.md` | the stack, the commands that build, test and run the project, the layout folder by folder, the key files, the files worked on most | at the start of every chat (about 200 to 400 tokens) |
| `memory/index.md` | every folder, and each source file with one line on what it is for and what it defines (functions, classes, exports) | only when it needs to find something |
| `memory/tools.md` | where the tools the project uses are installed on this machine (node, python, cargo, docker, …) with their versions, one section per machine | only when a tool is not found |
| `memory/notes.md` | decisions, conventions and gotchas; yours and Claude's to add to | when it matters |
| `memory/handoff.md` | where the last chat that wrote a handoff left off | when picking work back up |

Only the short block is loaded into every chat; it points at the rest, which costs nothing until it is read. Claude then goes straight to `src/cart.ts` instead of searching for "cart".

- **Your CLAUDE.md is safe.** The block sits between two marker comments. Everything outside them is yours and is never changed; with no CLAUDE.md, one is made. `/map remove` takes the block out again and leaves the file as it was.
- **It learns.** The plugin counts which files chats in the project read and edit and which build and test commands worked, on your machine only. The next `/map` puts the most used ones into the block, so the map gets closer to how you actually work.
- **It stays current.** `/map` again refreshes it; an unchanged project leaves CLAUDE.md untouched. With the setting on `auto`, the map is written by itself when you open a project that has none, and refreshed once it is a week old.
- **Notes that last.** "Have Claude add notes…" in the Memory tab (or `/map notes`) puts a prompt in the prompt box that has Claude read the central files once and write how the project fits together into `memory/notes.md`. That turn costs tokens once; later chats save them. Notes are never overwritten by a refresh.
- **What is left out.** Dependencies and build output (`node_modules`, `dist`, `target`, virtual environments, …), hidden folders other than a few like `.github`, lockfiles, and what the project's `.gitignore` names. File contents are not copied: only names, the first comment line and the names of what a file defines.

| Command | What it does |
|---|---|
| `/map` | Write or refresh the project map |
| `/map show` | Open the Memory tab and answer with the map's size and age |
| `/map notes` | Put the prompt that has Claude write the notes into the prompt box |
| `/map remove` | Take the block out of CLAUDE.md (the memory folder stays) |

Commit `CLAUDE.md` and the memory folder if your team should share the map. `memory/tools.md` names paths on your machines (your user name may be part of them): add it to `.gitignore` if the repository is public. Another folder name than `memory` can be set in the options. The home folder and Claude Code's own folder are never mapped, and cloud sessions do not write a tools file, since their machine is gone when the session ends.

## Commands

| Command | What it does |
|---|---|
| `/tokens` | Open the stats pane and answer with today's cost, this chat's cost, the limits, the context and the cache in one line |
| `/tokens export` | Write usage per day, device and model to a CSV file |
| `/devices [sync \| name <name> \| forget <name>]` | What each device used; sync, rename or remove one |
| `/map [show \| notes \| remove]` | Write or refresh the project map in CLAUDE.md and the memory folder |
| `/preflight [prompt]` | Check a prompt (or the draft in the prompt box) |
| `/handoff [focus]` | Write a handoff |
| `/handoff-load` | Put this folder's latest handoff in the prompt |
| `/cache` | One line: is the cache hot, how long is left or how long it has been cold, what a cold start costs, what the cache has saved |
| `/keepwarm [on\|off]` | Turn keep-warm on or off |

## Settings

In `/config` or the plugin's options: cache lifetime (`auto`, `5m`, `1h`), keep-warm and how long it runs, the cooling warning, preflight mode (`prefix`, `always`, `auto`, `off`), the helper model, the expensive-turn warning, a daily and a monthly budget, the handoff threshold, project memory (`suggest` tells you once per project that `/map` exists, `auto` writes and refreshes the map by itself, `off` leaves only `/map`) and its folder name, whether the usage bar shows, and device sync (the shared folder or the GitHub token, and this device's name). The Keep-warm and Preflight buttons in the stats pane apply at once.

## Privacy

Usage Pilot runs inside Claude Code on your machine and sends nothing anywhere by itself.

- It reads Claude Code's transcripts for the usage figures the API reported. It keeps sums per hour, model, folder and chat in its own store under your Claude Code configuration folder.
- Preflight, auto effort, handoff and keep-warm call Claude through your own session, as any prompt does.
- Project memory writes only inside the project: the block in `CLAUDE.md` and the memory folder, and only when you run `/map`, write a handoff in a project that has a map, or have set it to `auto`. To fill `memory/tools.md` it asks the system where a few tools are (`which node`, `node --version` and the like). What chats in a project used is kept in the plugin's own store on your machine.
- Device sync is off until you set a folder or a token. It then writes the file described under [Devices](#devices) to that folder, or to a private gist through `api.github.com`, the only host the plugin talks to.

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

The hooks module is `hooks/register.tsx` (the wiring: state, events, commands, drawing). Beside it: `scan.ts` reads transcripts and builds the history, `sync.ts` is device sync, `memory.ts` the rules of project memory (what a map holds, how it is rendered and placed) and `project.ts` its reading and writing, `brain.ts` the prompts, cache state and advice, `pricing.ts` the prices and estimates, `ui.tsx` the panes, `fmt.ts` formatting. `types/index.d.ts` is the state contract. See [CHANGELOG.md](CHANGELOG.md) for what changed.

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
