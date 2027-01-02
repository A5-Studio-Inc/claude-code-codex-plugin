# Changelog

## 1.0.18-a5.9

- Jobs run inside a sandbox that refuses Unix sockets: the bridge then serves on a loopback port with a secret in its address, as on Windows. Behind a proxy it needs `localhost` or `127.0.0.1` in `NO_PROXY`; the bridge's own programs never use the proxy for it (AGT-351).
- The bridge's folder goes into the session's temp directory where `/tmp` is not writable (AGT-351).
- `CODEX_OUTER_SANDBOX=1` in Claude Code's environment says that a sandbox surrounds the session, in which Codex's own cannot start: jobs then run without it, inside that one, and a prompt that asks for a Codex sandbox is refused. A job's record keeps the limits that hold without the variable, for a session that doesn't have it, and such a session never shares a bridge with one outside the sandbox. Off unless set (AGT-351).
- `codex-msg` gets the bridge's address in its environment. As an argument, other users of the machine could read the secret in it (AGT-351).

## 1.0.18-a5.8

- Jobs start again after something deleted the bridge's folder of job temporary files. Before, every later job failed with `ENOENT` until the bridge restarted. A job that had files there fails with a message that says so, and a folder or link that someone else put in its place is still refused (PLAT-1097).

## 1.0.18-a5.7

- New setting `trustedHookOwners`: a job runs the Codex hooks of a listed GitHub owner's repository when the hook file is the merged one. Before, Codex silently skipped them in every job, so a repository's guards were missing. Off by default (PLAT-1067).

## 1.0.18-a5.6

- The bridge (relay, daemon and `codex app-server`) starts on the first use of Codex instead of with every session, so a session that never uses Codex runs none of them. As a session starts the plugin reads its saved jobs itself, and starts the bridge at once only when one was running or was interrupted, or when they cannot be read. The model list, the CLI version check, the removal of old job records and dead daemon logs, and the error for a missing Codex CLI come with the first use (PLAT-1048).
- Starting a Claude subagent no longer waits for a starting bridge, or starts one again whose daemon just went idle, to send the agent list. A codex call cut off while it started the bridge no longer blocks later ones (PLAT-1048).

## 1.0.18-a5.5

- Bound per-session Codex job state to all live jobs and the 40 most recently updated finished jobs, with previews for large records. The registry still supplies whole results, older jobs and session listings (PLAT-359).

## 1.0.18-a5.4

- Verify job scratch identity before reuse and removal, and retain scratch if a resume timed out while the app-server could still be loading it (PLAT-320).

## 1.0.18-a5.3

- Give each Codex job private temporary storage and exclude shared temp paths from workspace-write turns (PLAT-320).

## 1.0.18-a5.2

Fixed:

- A configured `nodePath` that does not exist on this machine no longer leaves the bridge to PATH alone. A settings file shared between machines can name a node only some of them have (an nvm path), and under launchd PATH has no node, so the bridge failed with "node" not found. The plugin now tries `/usr/local/bin/node`, then `/opt/homebrew/bin/node`, then PATH as before; a configured path that exists wins unchanged, and an empty setting still means PATH. The debug log names the node chosen and why (`codex bridge: node <path>: <reason>`). The plugin API reports no permission bits, so a configured file that exists but is not executable is still used and fails at the spawn, as before.

## 1.0.18-a5.1

A5 Studio fork of 1.0.18 (see "Keeping in sync" in the README).

Fixed:

- An in-process teammate's result no longer depends on the engine's idle notification. With `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` and `teammateMode` `in-process`, a named `codex:*` Agent becomes a teammate, which the engine offers no `SubagentHandback`: the wrapper's hand-back failed with "No such tool available" and its final text reached the lead only as an idle notification, which stopped arriving after a context compaction. The plugin now records `isTeammate` from the spawn. When a teammate's Codex turn ends, the wrapper sends `main` the result as the teammate's own `SendMessage` (no hand-back attempt), records that phase on the job record, and on its next step reads the call's outcome: delivered, the final text says where the result went; refused or unknown, the user is told (`codex_result` reads the result) and the final text is the whole result. A resume that ran no new turn sends nothing, a peer's resume (#18) sends one copy, not two, and a reload between the two steps neither sends again nor loses the outcome. Subagents that are not teammates are unchanged. Teammates spawned before the update keep the old behavior until respawned.
- Job records no longer pile up in `~/.claude/plugins/codex-agents/`, which `scripts/registry.mjs` never deleted. Each relay start now removes the records of jobs that run nothing and were last written more than 7 days ago (a running, starting or capacity-retrying job's record stays however old, as do records it cannot read), and temporary files of writes cut off that long ago. Writers and the pruner hold a per-record lock (`<id>.json.lock`), and the pruner reads a record again under it before removal, so another session's write landing meanwhile keeps it (writers of older builds take no lock and keep a short window). A relay start no longer revives an expired record from its cached or snapshot copy.
- Daemon logs no longer pile up in `/tmp/cxb-<uid>/` (`%TEMP%\cxb\`). Each daemon's start removes the logs of daemons that are gone (directory removed, or its recorded pid not running) and untouched for 10 minutes, so a relay's note written just before it launches its daemon stays; its own log and live daemons' logs stay. Its size and pid are read again right before removal, so a log a relay just wrote to stays.

## 1.0.18

Fixed:

- A Codex message that Claude Code refused to relay is no longer lost silently (#21). `message_agent` answered "Sent" as soon as the bridge queued the text, and the wrapper never read what its `SendMessage` relay returned, so where the plugin's `tool.check` allow does not count (a managed `cc-plugin-sec-default` without `allowModsToOverrideDenyRules`) a prompt auto mode could not answer or the user's denial dropped the message while Codex believed it delivered. The wrapper now reads the relay's outcome on its next step and tells Codex `Message to <name> not delivered` with the engine's reason; for the copy of a peer-resumed job's result to `main` (#18) it logs the refusal for the user instead of starting a new Codex turn. `message_agent` now answers that the message was queued.

## 1.0.17

Fixed:

- Codex sub-agent threads no longer pile up in the daemon. Codex subscribes the bridge to every thread a job spawns with `spawn_agent` and unloads none while it stays subscribed, so each sub-agent kept its MCP servers (computer-use's `cua_repl` among them) until the daemon exited; a day of jobs left dozens of such processes. When the plugin releases a job's thread, the daemon now unsubscribes its sub-agents at any depth too, a running one once its turn ends unless the job runs again first.
- A turn that ended during a plugin reload releases its thread once the reattached daemon replays its end; before, the reloaded plugin skipped the release and the thread stayed loaded.
- The agent list the plugin posts on every agent spawn, Codex or not, no longer keeps an idle daemon from exiting after 10 minutes.
- On Windows, a relay or launcher killed while it starts its child (a session that ends as it starts) left that `--launch` or `--daemon` process suspended for good: Node creates a detached child suspended and resumes it after creation. Each daemon now ends such processes once at start.

## 1.0.16

Changed:

- The bridge, the registry and `codex-msg` move from `bin/` to `scripts/`. The plugin directory blocks a plugin's `bin/` for non-Verified organizations and claude.ai organization sync rejects a top-level `bin/`. The new path is a new bridge build, so after an update the relay drains or stops the previous build's daemon, as on any version change.

## 1.0.15

Fixed:

- In auto mode a `codex:*` Agent call returns the Codex final message, not "The subagent ended without delivering a report through SubagentHandback". Since 1.0.10 the wrapper handed back only when `$.tool.list()` listed `SubagentHandback`, but that list is the session's tool pool and never holds a subagent's `SubagentHandback`, so the wrapper answered with plain text, which auto mode does not deliver. The wrapper now always calls `SubagentHandback` first and falls back to the final text only after that call fails (the engine does not offer the tool, as in default mode).

## 1.0.14

Changed:

- The four `codex:*` agent types register in `default` permission mode instead of the parent session's. Each type is one `$.agent.register` call written out, and `rpc` calls take no type argument, the form the plugin directory's code checks accept.
- README: new section "What this plugin runs, reads and sends" lists the programs the plugin starts, its network targets, what reaches Codex, which hooks read or allow what, and why it needs no credential.

Fixed:

- `claude plugin validate` reports no type errors in tests/codex.test.ts (the `agent.list` mock's shape, a `string | { base64 }` body).

## 1.0.13

Fixed:

- No more `session.append hook was skipped` transcript lines where Claude Code's managed `cc-plugin-sec-default` runs first (#20). The hook now matches only the `note` and `tool-result` doors it reads; sec-default passes `attachment`, `hook-context` and `compaction` rows over user plugins, and the engine's structured-output enforcement row (door `note`) was never skipped.

## 1.0.12

Fixed:

- Workflow structured output repairs invalid JSON objects and rejected `StructuredOutput` calls on the same Codex thread, using the engine's error text. Each wrapper turn permits at most two repair turns, then ends with an explicit failure and the last Codex result.

## 1.0.11

Fixed:

- Workflow schema wrappers complete through `StructuredOutput` even when the request-specific tool is absent from `$.tool.list()` and the Workflow transcript cannot be read. On engines without request tools/schema in their hook events, the wrapper observes the engine's structured-output enforcement row at `session.append` and submits the parsed Codex JSON on the next step. The signal is scoped to that agent and cleared when its turn ends.

## 1.0.10

Fixed:

- Workflow-spawned `codex:*` wrappers finish even when the engine cannot read their transcript. Completion uses the offered `StructuredOutput` tool for schema runs (passing through a JSON object, or reporting a non-JSON result explicitly), otherwise the offered hand-back tool or final text. A finished job whose completion hook fails three times ends with its error and Codex result instead of silently awaiting forever.

## 1.0.9

Added:

- `codex:*` agents accept calls without a `name`, including Workflow scripts. The plugin generates a model-prefixed task slug and numbers collisions, using it for the job record, roster and messaging. Native unnamed agents stay unnamed; messages to the generated name route by agentId. Explicit taken names are still refused.

## 1.0.8

Added:

- After a reload onto a new plugin version while Codex turns run, the plugin says once that its bridge still runs the previous version until those turns end, and that restarting Claude Code applies the update now at the cost of those turns.

## 1.0.7

Fixed:

- `codex_stop` and TaskStop also stop the sub-agents a job started with Codex's own agent tools (#19). Interrupting a lead's turn left its sub-agents running and editing files, and each sub-agent's completion note revived the stopped job as running. A stop now interrupts every sub-agent turn below the job's thread, sub-agent notes never revive a job, and a turn Codex starts by itself on a stopped job is interrupted at once (main's resuming `SendMessage` still starts one). When anything still runs after the interrupts, `codex_stop` says so instead of reporting success. Background commands a turn left running can outlive the interrupt; the plugin cannot kill them.

## 1.0.6

Fixed:

- A job whose wrapper another Codex job's message resumed reports to main (#18). Claude Code makes the sender of a resuming message the wrapper's caller, so its hand-back and task notification went to that job's wrapper, which never reads them, and main heard nothing. Such a wrapper now first sends main its result as a message, then hands back as before.

## 1.0.5

Added:

- `codex_stop(id)` stops a Codex job by agentId or name, also one whose wrapper agent already ended (#16).

Fixed:

- TaskStop and `codex_stop` stop a job reliably (#16). The job is marked stopped and the turn the bridge reports running is interrupted (not the turn id the record holds, which may be stale), up to 3 attempts. A job still starting (first turn pending, or waiting for a capacity retry) never starts its turn and ends interrupted with activity `stopped by the user`. Other agents' messages to a stopped job are refused with "<name> was stopped by the user": a Claude subagent's `SendMessage` is not delivered, and a Codex job's `message_agent` gets it as its not-delivered notice. Only `SendMessage` from the main session resumes the job, which clears the stop. A turn that `SendMessage`'s hook started for a message Claude Code then did not deliver is interrupted.
- A turn failing at model capacity is retried with `continue` up to 4 times, after 30 s, 1, 2 and 4 min (plus the bridge's 30 s hold of a failed turn), instead of once; then the job fails with `(still at capacity after 4 retries with "continue")` (#14). Capacity is detected from `codexErrorInfo` `serverOverloaded` or `httpStatusCode` 503/529 at any depth, an error message with "at capacity", "overloaded", 503 or 529, or the latest Codex `error` warning. A retry whose start throws counts as an attempt and the next is scheduled. A normal turn end resets the count; TaskStop cancels a pending retry.
- A failed wait during a plugin reload ("codex recovery failed ... registry/write ECONNREFUSED") no longer ends the job as interrupted (#7): `codex_await` pauses and goes on, and a new daemon's recovery settles turns that really died. Agent spawns and codex calls try a failed recovery up to 3 times.
- Registry reads and writes during a relay handover no longer fail SendMessage or recovery: a refused or reset connection (ECONNREFUSED, ECONNRESET) is retried against the current relay's registry, so "could not read whether X is a Codex job" and "codex recovery failed ... registry/write ECONNRESET" no longer surface for a one-off refusal.
- The `$.store` job snapshot no longer fails recovery or job updates (#15). Its writes are best effort: a store lock kept busy by another session is only logged. A failed recovery is retried on the same relay, outside the calling hook's time budget, instead of staying failed until a reload; a retry left by a relay that exited no longer affects the next relay. The snapshot is written only when a field recovery reads changes, not on digest, activity, token or warning updates, so sessions contend for the lock far less; a newer snapshot copy of a job no longer blanks those fields in its registry file.

## 1.0.4

Fixed:

- A `Codex(...)` row in the transcript has the blank line above it that native tool rows have.

## 1.0.3

Fixed:

- Wrapper agents no longer fail en masse under load, losing turns (#7, #12, #14). A wrapper step whose `turn.step` hook fails or runs out of time is answered with another `codex_await` call instead of falling to the wrapper's Claude model, whose prompt now says to call `codex_await` again on an error and never to compose a message or report of its own.
- `codex_await` rides out a bridge outage: while the relay is down or restarting it tries again every 10 s within its wait instead of ending the job. A daemon that stops mid-turn still ends the job as interrupted.
- The relay is started from the session's `session.start` hook, so one restarted during a short hook (such as `codex_await`) is no longer killed when that hook ends. After an outage each call starts it up to 3 times.
- Hooks wait for the bridge without spending their time budget. Agent spawns, `codex_list`, `codex_result` and `SendMessage` retry while the bridge restarts; only a refused connection is retried, so a request that reached the daemon is never sent twice.
- Refusals say why: "the message did not reach Codex", "the Codex job did not start" and the `codex_await`, `codex_list` and `codex_result` refusals now carry the hook failure's kind and message (#11).
- `SendMessage` to a finished or interrupted job, also one Claude Code no longer lists as an agent, starts a new turn on its thread (#8, #14). Where `SendMessage`'s hook did not start it, the resume starts the turn from the message. A resumed wrapper never hands back the previous result again; when no new turn ran, it says so.
- Jobs whose wrapper ended stay reachable while they run or within 30 minutes of finishing: `list_agents` shows them, `message_agent` reaches them, and their names count as taken for new Agent calls.
- The final message is no longer cut at 20,000 characters: the hand-back and `codex_result` carry it whole (#9). The 20,000-character cap on `message_agent` messages is unchanged.
- The daemon no longer ends Codex and its running turns when the relay goes away while Claude Code still runs: it keeps them while the Claude Code process lives, and exits 20 s after that process is gone. The 10-minute idle exit (no turn running, no request) now applies with or without a relay.
- A job started while another spawn or a cold bridge kept the plugin busy no longer stays `starting` forever: the spawn hook returns once the subagent exists and the first turn starts after it, outside the hook's time budget. When that start fails or hangs for 60 s, `codex_await` starts the turn itself; a start lost to a plugin reload ends the job as failed with the reason.
- A relay no longer starts a second daemon over a busy one: it asks `/health` 3 times, 5 s each, and when the daemon's pid lives, waits up to 30 s more, then fails with a message to end that process. A daemon's cleanup removes only its own directory.

Changed:

- `codex_await`'s answer for a Codex message carries each message's recipient and full text, so the wrapper relays the real text.
- Codex's own sub-agents (helpers a job starts with Codex's agent tools) are told to report to their lead through Codex's tools and not to use the `claude_agents` tools; only the job itself messages Claude-side agents (#10).
- The daemon log moved from `<dir>/daemon.log` to `<dir>.log` beside the daemon directory (`/tmp/cxb-<uid>/`, on Windows `%TEMP%\cxb\`), so it survives the daemon's shutdown. It has one timestamped line per lifecycle event: relay attach and detach, the Claude Code pid watched and gone, Codex start and exit (with code and stderr tail), grace, shutdown reason, health waits and relaunches, idle exit. Over 1 MiB at launch it is cut to its last 256 KiB.

## 1.0.2

Fixed:

- An agent type named after a built-in object key (`codex:constructor`, `codex:toString`) is no longer taken for a Codex agent; only `codex:luna`, `codex:sol`, `codex:astra` and `codex:terra` are. Found by @tahirmajid.

Changed:

- The README no longer says a job costs no Claude tokens: the plugin calls no Claude model, but Claude Code's own background-agent summarizer (a small Haiku call reading the wrapper's transcript) runs for these agents as for any background subagent.

## 1.0.1

Fixed:

- A Codex turn that failed now releases its thread too, so Codex unloads it and stops its MCP servers (`codex-msg` and others); a later `SendMessage` resumes the thread first.
- On macOS and Linux, stopping the bridge daemon now also stops the processes Codex started (its MCP servers), not only Codex: Codex runs in its own process group, which gets SIGTERM, then SIGKILL after 1 s. When Codex exits on its own, what is left of that group is stopped too.
- A message is no longer sent to Codex twice: when steering the running turn times out, `SendMessage` reports it as not delivered (Codex may already have it) instead of starting a new turn with it, and two messages sent at once to a finished job start one turn, the second steering it.
- A Codex thread started for an Agent call whose spawn then fails is released instead of staying loaded.
- `SendMessage` to a finished job no longer starts a second, empty Codex thread: the engine resumes the subagent through `agent.spawn`, which now passes such a resume on, so the job keeps its thread, name and settings (#4). A resume of an agent with no saved Codex thread is refused with a reason instead.
- TaskStop no longer misses a stop: it sends `turn/interrupt` up to 3 times, until the bridge reports the turn ended.

Added:

- A turn that fails because the model is at capacity is retried once: after 30 s the job starts one turn on the same thread with the text `continue` (never the original prompt), and its wrapper keeps waiting. A second capacity failure ends the job as failed; TaskStop or a `SendMessage` during the wait cancels the retry.

## 1.0.0

Breaking:

- The Codex-side MCP server is renamed `claude_session` -> `claude_agents`, and its tool `message_claude(text)` -> `message_agent(text, to?)`. The old names are gone; resumed jobs get the new ones on their next turn.
- A `codex:*` Agent call needs a `name`, and one that `main` or a running or recently finished agent (30 minutes) already has is refused. The job is called by that name, not by its description.

Added:

- Agents message each other: `message_agent` takes `to`, a recipient agent's name or id (another Codex job, a Claude subagent, or `main`, the default), and the job's agent sends it with `SendMessage`. A name no agent has is not sent; Codex is told so instead.
- `list_agents`: the session's agents a job can message (running or finished within 30 minutes), with name, type, status and task.
- A message to a Codex job from another agent arrives as `Message from agent <name>:` and the text, so Codex knows whom to answer.

Also:

- A codex binary that is not found (`spawn codex ENOENT`, e.g. after nvm switches Node versions, whose global npm packages are per version) now says how to fix it: install `@openai/codex` for the node on PATH or set `codexPath`.
- On Windows, with no codex on PATH, the bridge runs the Codex desktop app's `codex.exe` (Store package `OpenAI.Codex`, found with `Get-AppxPackage`): no npm install needed, and it survives app updates and nvm switches.

## 0.2.10

- Clarify timing in `codex_list` and `codex_result`: running jobs show their elapsed time; finished jobs show `ran 7m 22s, finished 53m ago` alongside their status. The finish age uses the same `turnEndedAt` as the 30-minute filter. Older records without an end timestamp omit timing.
- Keep the default filter unchanged: a short runtime does not mean a job finished recently.

## 0.2.9

- Keep `codex_list` focused on active jobs and jobs finished within the last 30 minutes, newest first. With `all: true`, list the full session history.
- Record end times for jobs interrupted by a restart or failed outside a normal turn end, so they remain visible for the same 30-minute window.
- Report the number of older finished jobs hidden, including when no active or recently finished job remains. `codex_result` and `SendMessage` still reach every saved job.

## 0.2.8

- Fix a bridge that stayed down until Claude Code restarted. A terminal can preload a file of its own through `NODE_OPTIONS` and delete it later (cmux's `restore-node-options.cjs`); from then on every node the session started exited before running a line, so each restart of the bridge failed at once with "the codex bridge stopped". The bridge now runs with `NODE_OPTIONS` minus preloads of files no longer on disk, and its daemon, Codex and Codex's own node commands inherit that.
- A bridge that stops before it is ready refuses the Agent spawn or codex call with how it ended, the last lines it wrote to stderr (or the daemon log's tail) and what to do. Every later codex call or spawn starts it again; no restart of Claude Code is needed.
- Check the Codex CLI version at each bridge start (`codex --version`, read once by the relay): a CLI older than 0.160.0 refuses each codex:* spawn with the version found, the version needed and how to update; `codex_list` and `codex_result` still read jobs and add a warning. A CLI that does not run refuses with the reason and how to install it.
- Fix a deadlock under many simultaneous jobs: the bridge's registry HTTP server now runs on a worker thread. Before, a bridge blocked in a synchronous stdout write (host not draining the pipe while its handler awaited a registry call) left every registry read/write timing out after 30 s until the bridge was restarted.

## 0.2.7

- Codex `error` notifications (model capacity, rate limits, retries, failed remote compaction) are warnings, never a job failure: `codex_list`, `codex_result` and the turn digest show them, the job stays running and its wrapper keeps awaiting.
- The bridge holds a failed `turn/completed` for 30 s (`CODEX_BRIDGE_FAILED_HOLD_MS`) and drops it when the thread works on; a failure with no work after it ends the turn then.
- A settled job whose thread shows new items runs again, with a warning; a failed turn keeps its thread subscribed so such work is seen.

## 0.2.6

- Save each Codex agent atomically outside temporary and versioned directories; retain jobs across process restarts and independent Claude sessions.
- Reconcile `codex_list` and `codex_result` with native agents, including restored IDs under a changed session ID. List all session jobs and retain interrupted or missing jobs.
- Resume saved Codex threads before delivering `SendMessage`; refuse missing threads and end wrappers instead of retrying `codex_await` errors.
- Keep bridge waits below the host's 30-second HTTP cap and retry that timeout without declaring the Codex turn lost.
