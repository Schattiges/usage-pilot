# Handoff

Rewritten at the end of each session that changed the repository. Last: 2026-12-10, version 1.2.0, released: `main` was fast-forwarded to it (the marketplace installs from `main`). The repository has no tags and no GitHub releases; 1.0.0 was released the same way.

## State

- 1.1.0: Cowork is a device of its own; devices can be linked from the Devices tab or `/devices link`; `usage_report` tool in Cowork; `/tokens` answers in text where no pane is drawn; the plugin's log merges writes of parallel sessions; two gists made at once settle on the older.
- 1.2.0: preflight and handoff ask before calling a model (`confirmCalls`); a limit window whose reset time passed shows 0% instead of its last reading; the context shown follows a compaction at once; the Now tab says when its totals are this device alone; a new chat is told when the folder's last chat left a handoff.
- `claude plugin validate .` passes, `claude plugin test .` passes (54 tests), the type-check is clean.

## Not verified

- Nothing was run in a real Cowork session or on a second real device. The Cowork detection rests on environment variable names read from the CLI binary (see engine-notes).
- Whether Cowork shows plugin options, slash commands and panes for a hooks module is unknown; the code works either way (field in the tab, command, tool, text answers).

## The report that started 1.2.0, and what is still open

The owner saw different totals per device ("$3 here, $4000 there"). Each device shows its own history until all are linked with the same token; before 1.1.0 Cowork and cloud sessions could not be linked without a settings screen, and Cowork counts only from the day the plugin was added (it has no transcripts). If the totals still differ once every device is linked and "All N devices" shows on each, that is a real bug: compare the device files in the gist (`usage-pilot-<id>.json`) against each device's own Devices tab.

## Next, if asked

- Package `usage-pilot.plugin` for Cowork (the plugin-authoring skill's packaging steps; exclude `.git`, `.claude`).
- A tag or a GitHub release, if the owner wants one (none exists yet).
