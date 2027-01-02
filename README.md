<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Codex for Claude Code. Illustration of a Claude Code session: one Codex agent is still running npm test, another has completed, and a one-line notice wakes Claude with its result.">
</p>

A Claude Code plugin that runs OpenAI Codex (luna, sol, astra, terra) as native Claude Code background subagents. Claude hands a task to a `codex:sol` agent through its own Agent tool and carries on. The job shows in the native task list, `SendMessage` and `TaskStop` reach it, and when Codex finishes, the native `Agent "<description>" finished` notification brings Claude the Codex final message, word for word. Codex approval requests show up as Claude Code dialogs.

<p align="center">
  <img src="./assets/readme/demo.gif" width="100%" alt="Demo: Claude starts a codex:sol agent that writes calc.js with two hidden bugs, then runs a reviewer and a test writer in parallel. The test writer asks Claude a question mid-task, Claude answers, both agents report back through native finish notifications, and Claude summarizes the two bugs they found.">
</p>

## How it works

<p align="center">
  <img src="./assets/readme/flow.svg" width="100%" alt="Four steps: Claude starts a codex:luna background agent and moves on; Codex works in its own sandbox while the native task list shows progress; escalations go to a Claude Code dialog in ask mode or to Codex's reviewer in auto mode; the result arrives as a native task notification and SendMessage continues the thread.">
</p>

The plugin registers four agent types, one per Codex model family: `codex:luna`, `codex:sol`, `codex:astra` and `codex:terra`. Claude uses them like `general-purpose`, so you can ask in plain words, for example "have a Codex agent fix the flaky retry test". Claude turns that into an Agent call like this:

```json
{ "subagent_type": "codex:sol", "name": "retry_fix", "description": "Fix flaky retry test", "prompt": "effort: medium\nFix the flaky test in retry.test.ts and run it." }
```

`name` is optional: when omitted, the plugin generates a lowercase slug from the description (else label or prompt), prefixed with the model family and shortened to 30 characters. Collisions get `-2`, `-3`, and so on. The plugin shows this name in `list_agents` and routes messages to it by native agentId; the native spawn stays unnamed. An explicit name held by `main` or a running or recently finished agent (within 30 minutes) is still refused. Workflow scripts can use `agent(prompt, {agentType: 'codex:sol', label})` without a name.

### Which agent Claude picks

Each agent type's description in Claude's agent listing opens with when to use it, so Claude routes by it:

| Agent type | Model | Default effort | Use it for |
| --- | --- | --- | --- |
| `codex:sol` | Newest Sol model | high | Normal tasks: implementation, debugging, analysis, review, anything needing judgement. The default. |
| `codex:luna` | Newest Luna model | max | Simple mechanical work and searches: find/grep/list, bulk renames, boilerplate, straightforward well-specified edits, data gathering. Cheap and fast. |
| `codex:astra` | Newest Astra model | high | Only when you ask for astra explicitly. |
| `codex:terra` | Newest Terra model | high | Only when you ask for terra explicitly. |

In short: `codex:sol` is the default for normal tasks, `codex:luna` is for fast searches and easy mechanical tasks, and `codex:astra` and `codex:terra` run only when you explicitly ask for them.

Each agent runs the newest model of its family listed by the Codex CLI, comparing numeric versions regardless of list order. With no model of that family, the Agent call is refused with advice to update the CLI (`npm i -g @openai/codex@latest`, or update the ChatGPT app on macOS). Runtime status and job listings show the actual model id chosen.

What happens then:

- The plugin starts the Codex thread and turn itself, with the Agent call's prompt exactly as given (header lines taken off), in the Agent call's `cwd` or the session's. Nothing is relayed through a Claude model.
- The agent the engine starts for it is a thin wrapper. Every model request of its loop is answered by the plugin (a `turn.step` hook): while Codex works, the wrapper calls the plugin's `codex_await` tool, and once the Codex turn ends, it hands back the Codex final message, verbatim. Codex `error` notifications (model capacity, retries, a failed compaction) are warnings shown by `codex_list` and `codex_result`, not an end; a failed turn end counts only when the thread does no more work for 30 s, and then the thread is released (its MCP servers stop). A turn that failed because the model is at capacity (`codexErrorInfo` `serverOverloaded` or HTTP 503/529, or "at capacity", "overloaded", 503 or 529 in its error or the latest Codex warning) is retried with `continue` on the same thread (the original prompt is not sent again) up to 4 times, after 30 s, 1, 2 and 4 min; then the job fails. A retry that does not start counts as one; a turn that ends normally resets the count. Where the engine requires a background subagent to report through `SubagentHandback` (auto mode), that call carries it; where the engine does not offer that tool, the failed call is followed by the message as the final text. An in-process teammate (agent teams' `teammateMode` `in-process`), which the engine offers no `SubagentHandback` and whose final text reaches the lead only as an idle notification, instead sends `main` the result as its own `SendMessage`; its final text then says the result went to `main`, or, when that send was refused or its outcome is unknown, is the whole result and the refusal is logged for the user. The plugin itself never calls a Claude model. While the bridge is down or restarting, `codex_await` waits for it (trying again every 10 s) instead of ending the job. Claude Code's own background-agent summarizer still runs for the wrapper, as for any background subagent: a small Haiku call that reads the wrapper's transcript and writes its panel line.
- The wrapper is a real background subagent: it is in the task list ("↓ to manage"), and its finish row and the notification Claude reads are the engine's own.
- `SendMessage` to the agent (by its agentId, or the `name` the Agent call gave) goes to Codex first: it steers the running turn, or, once the agent finished, starts a new turn on the same Codex thread and resumes the agent, which then notifies again; the resumed agent keeps its job, name and settings. This also holds for an interrupted job and for one Claude Code no longer lists as an agent. A resumed agent never hands back the previous result again; when no new Codex turn ran, it says so. A steer that times out is reported as not delivered rather than sent again as a new turn. If Codex refuses the message, `SendMessage` reports it as not delivered, with the reason (for a failed hook, its failure kind and message). Sent by another agent (a Claude subagent, or another Codex job), it reaches Codex as `Message from agent <name>:` and the text, so Codex knows whom to answer; from `main` it arrives as it is. A job the user stopped refuses other agents' messages ("<name> was stopped by the user"); only `main`'s `SendMessage` resumes it, which clears the stop. When `SendMessage`'s hook started a turn but Claude Code then did not deliver the message, that turn is interrupted.
- Codex can message the session, other Codex jobs and Claude subagents mid-task (see Messages from Codex below), and a `SendMessage` reply reaches its running turn.
- `TaskStop`, stopping the task from the task list, or `codex_stop` stops the job: it is marked stopped and the turn the bridge reports running is interrupted (up to 3 attempts, until the bridge reports the turn ended). A job still starting (first turn pending, or waiting for a capacity retry) never starts its turn and ends interrupted with activity `stopped by the user`.

### Prompt header lines

Optional lines at the very top of the prompt, one `key: value` each, set how Codex runs. They are taken off before Codex sees the prompt; everything after them is passed as given.

| Line | Values | Default |
| --- | --- | --- |
| `effort:` | low, medium, high, xhigh, max, ultra (luna does not take ultra) | the model's own (luna max, the others high), unless `defaultEffort` or the project sets one |
| `sandbox:` | read-only, workspace-write, full-access | `defaultSandbox` |
| `approvals:` | auto, ask, never, yolo | `defaultApprovals` |

An effort the model does not take, an unknown sandbox or approvals value, a key given twice, or a prompt with nothing after its header refuses the Agent call before any agent starts. `approvals: yolo` means no sandbox and no approvals; Claude is told to use it only when you asked for it explicitly in the request.

### Messages from Codex

A Codex job can message any agent of the Claude session mid-task, as a native background subagent can `SendMessage`: `main`, another Codex job, or a Claude subagent. Use it for a question, a blocker, an important interim finding, or coordination with a peer. Each Codex thread gets one extra MCP server, `claude_agents` (`scripts/codex-msg`, Node, no dependencies), with two tools and developer instructions saying when to use them:

- `message_agent(text, to?)`: `to` names the recipient as `list_agents` shows it or the task gives it (its Agent call `name`, or its agentId); without `to`, or with `main`, it goes to the main session. The tool posts the text to the bridge daemon (`POST /msg`), which holds it for the job's agent; the agent's `codex_await` returns early with each message's recipient and full text, and the plugin has the agent send the text to that recipient with its own `SendMessage` call, word for word, then wait again. In auto mode the plugin allows that call itself through a `tool.check` hook, only for the call it made: no model request produced the step, so auto mode's classifier has no verdict for it. A managed `cc-plugin-sec-default` drops a user plugin's allow unless `allowModsToOverrideDenyRules` is set, so relays then follow the normal permission path. A refused relay comes back to Codex as `Message to <name> not delivered` and the engine's reason; a refused copy of a peer-resumed job's result to `main` is logged for the user instead, since telling Codex would start a new turn. `message_agent` itself answers that the message was queued. A name no agent of the session has, or a job the user stopped, is not sent to: Codex gets `Message to <name> not delivered` and the reason as a new user message instead.
- `list_agents()`: `main`, then each Codex job and Claude subagent of the session that runs or finished within the last 30 minutes, with its name, type, status and task. A Codex job whose wrapper agent ended is listed and reachable too, and its name counts as taken. The plugin sends this list to the bridge as jobs and subagents start and on each `codex_await` poll (every 20 s or sooner), so it is at most that old. An older agent is left out of the list but still takes a message by its name.

The recipient sees the native message row from the sending agent; a Codex recipient reads it mid-turn as `Message from agent <name>:` and the text (a finished one is woken: a new turn on its thread). A reply is an ordinary `SendMessage` back. Messages between agents are not copied to `main`; each sending job's `codex_result` digest lists them (`message to <name>: ...`). Only the job itself uses these tools: its developer instructions tell Codex's own sub-agents (helpers it starts with Codex's agent tools) to report to it through Codex's tools instead.

It is an MCP server, not a shell command, because Codex's sandboxes refuse a shell command's `connect()` to the bridge's Unix socket: both `read-only` and `workspace-write` fail with EPERM (tested with `codex sandbox`, Codex CLI 0.160), and only `network_access = true` lifts that, which opens the network too. Codex starts its MCP servers outside the job's sandbox, so `message_agent` works in every sandbox, and in testing it ran without an approval prompt under `approvals: ask`.

Each job uses the Agent call's explicit or generated `name`; the record numbers it only when an older job already has that name. The Codex thread carries the name too, so the session is easy to find in the Codex app, `codex resume` and `codex agents`.

## Install

At a Claude Code prompt:

```
/plugin marketplace add A5-Studio-Inc/claude-code-codex-plugin
/plugin install codex@codex-plugin
```

Or in one line, answering `y` to add the marketplace and then choosing a scope:

```
/plugin install codex --marketplace A5-Studio-Inc/claude-code-codex-plugin
```

From a shell:

```
claude plugin marketplace add A5-Studio-Inc/claude-code-codex-plugin
claude plugin install codex@codex-plugin
```

The fork keeps upstream's marketplace name, `codex-plugin`, so the plugin stays `codex@codex-plugin` and settings that enable it keep working. To move an install from upstream to the fork, the `codex-plugin` marketplace's source must name the fork: where `extraKnownMarketplaces` in a settings file declares it (A5 hosts do, through a5-hosts' managed settings), change the entry's `repo` there, since Claude Code refuses to add a marketplace whose source differs from that entry; otherwise `claude plugin marketplace remove codex-plugin` and add the fork. Then `claude plugin marketplace update codex-plugin` and `claude plugin update codex@codex-plugin`; a session picks the new version up when it next starts. On A5 hosts the rollout path is a5-hosts: once its unit lands, it declares this marketplace and pins the plugin to a fork commit for every account that runs Claude Code, and bumping that pin is how a fork update rolls out, never a hand install. Until then those hosts' managed settings still name upstream.

### Requirements

- Claude Code with the hooks plugin API (function hooks, currently early access).
- The Codex CLI 0.160.0 or newer, with `codex app-server`. An older one refuses each codex:* spawn with the version found and how to update. It ships inside the ChatGPT desktop app on macOS, or you can install it separately.
- Node 18 or newer.
- macOS, Linux or Windows 10/11. On Windows install the Codex app or the Codex CLI with `npm i -g @openai/codex` (or point `codexPath` at a `codex.exe`); Codex runs its shell commands in PowerShell there.

## Tools

Besides the agent types, Claude sees three tools as `mcp__codex__<name>`:

| Tool | Parameters | What it does |
| --- | --- | --- |
| `codex_list` | `all` | Lists active jobs and jobs finished within the last 30 minutes, newest first, with model, status, tokens and current activity. With `all: true`, lists the session history available in the registry, including restored, interrupted and missing jobs. |
| `codex_result` | `id`, `full` | Status and final message. With `full=true` it adds the turn digest: commands with exit codes, file changes and messages. |
| `codex_stop` | `id` | Stops a job as `TaskStop` does, also one whose wrapper agent already ended: interrupts its running turn or cancels a turn about to start. Other agents' messages then do not restart it; `main`'s `SendMessage` does. |

Since 0.2.9, the default list reports how many older finished jobs it hides, including when no active or recently finished jobs remain. `codex_list` with `all: true` lists them; `codex_result` and `SendMessage` still reach any of them.

`id` is the agent's agentId or the job's name (its description, as `codex_list` shows it); `codex_result` and `codex_stop` reach saved jobs, including older ones and other sessions'. The list reconciles saved jobs with Claude's native agent IDs, so a restored agent is still included when Claude's session ID changes. A third tool, `codex_await`, serves the wrapper agents alone and refuses any other caller.

Jobs are saved separately under `~/.claude/plugins/codex-agents/` (`CLAUDE_CONFIG_DIR/plugins/codex-agents/` when set), outside temporary task folders and versioned plugin installs. After a process restart, a running job is shown as interrupted; `SendMessage` loads its saved Codex thread with `thread/resume` and starts a new turn before resuming the wrapper. If its saved record or thread is missing, the message is refused with a clear reason and the wrapper stops instead of retrying `codex_await`. Records already lost by older versions cannot be reconstructed automatically. The session state keeps all live jobs and the 40 most recently updated finished jobs, using short previews for large records. Results, messages and listings can still reach older jobs through the registry. If a name is reused, lookup prefers a live job, then the newest spawn. Use an agent ID to address a specific job. Each relay start removes the records of jobs that run nothing (not running, starting or waiting for a capacity retry) and were last written more than 7 days ago, with temporary files of writes cut off that long ago; a record it cannot read stays. A message to such a job is then refused as one with a missing record.

Since 0.2.10, job lines distinguish runtime from time since finishing: `running 3m 10s` or `idle, ran 7m 22s, finished 53m ago`. Failed and interrupted jobs keep their status too. The finish age uses the same end timestamp as the default list's 30-minute filter; a seven-minute job finished 53 minutes ago is hidden by default. Older records without an end timestamp omit timing.

In the transcript each call is one row like a native one, for example `● Codex(list)` over `⎿  2 agents · 1 running`. While jobs run they are also named at the end of the hint line under the prompt (`codex: Fix flaky retry test (luna)`); the native task list (↓ to manage) shows and stops them.

## Configuration

Set these in the install screen or the plugin's config menu (`userConfig`):

| Option | Default | Meaning |
| --- | --- | --- |
| `codexPath` | `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex` | The Codex CLI. If the path does not exist, `codex` is looked up on PATH. |
| `nodePath` | `/opt/homebrew/bin/node` | Node used to run the bridge. If the path does not exist, `/usr/local/bin/node`, then `/opt/homebrew/bin/node`, else `node` on PATH. The chosen node and why are in the debug log (`codex bridge: node ...`). |
| `defaultEffort` | `per-model` | `per-model` uses each model's own default: max for luna, high for sol, astra and terra. Any other value (low, medium, high, xhigh, max, ultra) applies to every model; luna does not take ultra. |
| `defaultSandbox` | `workspace-write` | read-only, workspace-write, full-access. |
| `defaultApprovals` | `auto` | auto, ask, never. |
| `trustedHookOwners` | empty | GitHub owners, separated by commas, whose repositories' own Codex hooks run in jobs (see below). |

Both path defaults are macOS paths (Apple Silicon with Homebrew). Elsewhere, either keep them and put `codex` and `node` on PATH, or set absolute paths. An empty path also means PATH. On Windows npm's `codex.cmd` shim cannot run without a shell, so the bridge runs the npm package's `codex.js` with node instead, found beside a configured path or on PATH, or a `codex.exe` found there, else the Codex desktop app's own `codex.exe` (Store package `OpenAI.Codex`, located with `Get-AppxPackage` since its folder name changes with each app update); `codexPath` may also name a `codex.exe` or `codex.js` directly.

Codex skips a repository's own hooks (`.codex/hooks.json`) until somebody trusts them, keeps that trust per path, and says nothing in a job. With `trustedHookOwners` set, the plugin asks Codex for the hooks before a job's thread starts or resumes, and trusts those of a file for that job when both hold: the file is at the top of a checkout whose `origin`, as git would fetch it, is on GitHub under a listed owner, and it is identical to the one on the default branch as last fetched. The trust names each hook's content, so a hook that changes later isn't covered. Any other untrusted hook stays skipped, and the plugin names its file to you. The setting comes from `userConfig` only; a repository can't trust itself. The check runs when a thread is loaded: a job keeps its answer until its thread is loaded again. It needs git 2.45 or newer; with an older one the hooks stay skipped. It trusts what the checkout itself records: after you point `origin` at another repository, or change its default branch, run `git remote set-head origin --auto` and `git fetch --prune` there. It keeps out other people's repositories and local edits of the hook file. It doesn't compare the scripts a hook calls, so it is no defence against a process that runs as you. A trusted hook runs outside the job's sandbox.

A project can set its own defaults in `.claude/codex.json`. The plugin uses the nearest one found walking up to the project root:

```json
{ "effort": "medium", "sandbox": "workspace-write", "approvals": "ask" }
```

When a setting comes from several places, the prompt's header lines beat the project's `.claude/codex.json`, which beats `userConfig`, which beats the built-in defaults. For effort, the built-in default is per model (luna max, the others high); an `effort` in `.claude/codex.json`, or a `defaultEffort` other than `per-model`, replaces it for every model. The model family comes from the agent type, which runs its newest listed model: `codex:luna` uses Luna (fast, cheap), `codex:sol` uses Sol (the default for normal work), `codex:astra` uses Astra, and `codex:terra` uses Terra.

## Approval modes

- `ask`: you approve each escalation in a Claude Code dialog. The choices are Allow once, Allow for session and Deny, plus Allow always where Codex can save a rule.
- `auto`: Codex's own reviewer decides on escalations. It is looser than Claude Code's auto mode; in testing it approved writes outside the workspace.
- `never`: no escalation. The sandbox alone decides.
- `yolo`: full bypass with no sandbox and no approvals. Claude uses it only when you ask for it explicitly in the request, or when a project's `.claude/codex.json` makes it the default. You cannot set it as a user-wide default.

#### When Claude Code itself runs in a sandbox

Codex's sandbox can't start inside another one, so every command of a job would fail there. Whoever starts Claude Code in such a sandbox sets `CODEX_OUTER_SANDBOX=1` in its environment: each job then runs with `sandbox: full-access` and `approvals: never`, whatever the settings and `.claude/codex.json` say, and the sandbox around the session is what holds it. A prompt with another `sandbox:` or `approvals:` line is refused, because it would promise a limit that isn't there. A job's record keeps the sandbox and approvals it would have had without the variable, and a session without it runs the job with those. The other way round, a sandboxed session starts no new turn of a job that was started with a limit of its own; a turn that already runs keeps that limit, and a message still reaches it. Never set the variable where no sandbox surrounds Claude Code. The plugin doesn't guess it, and can't tell who set it: a project's `.claude/settings.json` can, in its `env` block. Such a project can already run commands outside Codex through its hooks, and make `full-access` or `yolo` the default in `.claude/codex.json`.

"Allow always" adds a `prefix_rule` to Codex's own rules file, `~/.codex/rules/default.rules`, managed like any Codex rule. That rule then applies to every Codex session on the machine, including ones started outside this plugin.

## Architecture

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="The hooks module in Claude Code sends requests over HTTP on a Unix socket to a detached daemon, which runs codex app-server over stdio. The relay, scripts/bridge.mjs, reads the daemon's event stream and passes it back to the hooks module as NDJSON on stdout.">
</p>

The hooks module starts `scripts/bridge.mjs` as a relay (and Codex starts `scripts/codex-msg` per thread, which posts to the same socket). The relay launches a detached daemon, or reattaches to one that is still running. The daemon owns `codex app-server` and serves an HTTP API on a Unix socket under `/tmp/cxb-<uid>/` (mode 0700, owned by your user). Where `/tmp` is not writable, the folder is in the session's own temp directory. On Windows, where Node cannot listen on a Unix socket and the plugin API refuses a named pipe, it serves on a random `127.0.0.1` port instead, every path under a random 128-bit secret, and keeps that address in `%TEMP%\cxb\`. It does the same, with the address in the daemon's own directory, where a sandbox around Claude Code refuses Unix sockets (`EPERM` or `EAFNOSUPPORT`) or the socket's path is too long for one (`ENAMETOOLONG` or `EINVAL`). Claude Code's own requests follow `HTTP_PROXY`, so a session behind a proxy must exempt the bridge: where `NO_PROXY` names `localhost` and not `127.0.0.1`, the plugin calls it as `localhost`. The module sends requests over that socket, and the relay streams the daemon's events back to it as NDJSON on stdout.

The bridge exists because the plugin API cannot write to a child process's stdin once it has spawned it, and `codex app-server` speaks JSON-RPC over stdio. The daemon runs detached so that Codex turns keep running through a plugin reload. The relay also serves the durable agent registry over a separate loopback address under a random secret, including when it reattaches to an older daemon. Existing plugin-store records are migrated on startup; new writes replace only the changed agent's file atomically, so independent sessions cannot replace each other's records. The plugin also keeps a bounded snapshot in `$.store` (one lock every session shares): it is written only when a field recovery reads changes, holds digest, activity, tokens and warning blank (the registry files keep them), and its writes are best effort, so a busy lock is only logged. A failed recovery is retried on the same relay; agent spawns and codex calls try it up to 3 times. HTTP waits use slices of at most 20 seconds, below the hook host's 30-second limit; that limit alone does not mark a running Codex turn as lost.

The relay starts on the first codex call, `codex:*` spawn or `SendMessage` to a Codex job, and again on the next one after it stopped (the daemon sat idle, crashed, or a plugin reload ended the relay), so a session that does not use Codex runs none of these processes and a stopped bridge never needs a restart of Claude Code. It starts with the session only when a saved job of that session was running or was interrupted (not one you stopped), so a reload loses no turn, or when the saved jobs cannot be read. As the session starts, the plugin reads those records itself, without a process. A missing or broken Codex CLI is therefore reported at the first use. Every relay start runs from the `session.start` hook's context, which no hook's time limit ends, so a relay started during a short hook such as `codex_await` outlives it (after a plugin reload that did not run `session.start` again, the calling hook starts it). After an outage a call starts the relay up to 3 times. Hooks wait for it in pauses that do not count against their time budget, and agent spawns, `codex_list`, `codex_result` and `SendMessage` retry a request the daemon refused to connect while it restarts; a request that reached the daemon is never sent again. When it cannot start, the call or spawn is refused with how it ended, the last lines it wrote to stderr (or the daemon log's tail) and what to do. A relay never launches a second daemon over one that does not answer: it asks `/health` 3 times, 5 s each, and while the daemon's recorded pid lives waits up to 30 s more, then fails with a message to end that process.

Each daemon logs one timestamped line per lifecycle event (relay attach and detach, the Claude Code pid watched and gone, Codex start and exit with its code and stderr tail, grace, shutdown reason, health waits and relaunches, idle exit) to `<dir>.log` beside its directory: `/tmp/cxb-<uid>/<key>-<build>.log`, on Windows `%TEMP%\cxb\<key>-<build>.log`. The log survives the daemon; over 1 MiB at a launch it is cut to its last 256 KiB. Each daemon's start removes the logs of daemons that are gone (their directory removed, or its recorded pid not running) and untouched for 10 minutes; it never removes its own log or a live daemon's. It runs with `NODE_OPTIONS` minus preloads (`--require`, `--import`, `--loader`) of files no longer on disk: some terminals preload a file of their own there and delete it later, which would stop every node before it runs a line.

Processes end with the work they serve:

- When a job's turn ends, the plugin unsubscribes from its thread (`thread/unsubscribe`). About a minute later `codex app-server` unloads the thread and stops the MCP servers it started for it: `codex-msg`, and those of Codex's own plugins, such as `computer-history`. Codex subscribes the bridge to every sub-agent thread the job spawned (`spawn_agent`) and unloads none of them while it stays subscribed, so the daemon unsubscribes those too, at any depth; one still running is released when its turn ends, unless the job runs again first. This also holds after a plugin reload: a turn that ended while no relay was attached releases its thread when the reattached daemon replays its end. A `SendMessage` to the job resumes the thread (`thread/resume`) before its next turn.
- While no relay is attached, the daemon keeps Codex and its running turns as long as the Claude Code process that started the last relay lives; 20 seconds after that process is gone (the Claude session ended) it exits. It also exits after 10 minutes with no turn running and no request, relay or not; the agent list the plugin posts on every agent spawn does not count as a request. Codex and every MCP server it started exit with it, and the daemon removes its directory only when that directory is still its own. The relay exits with the daemon, so none of these processes is left. The plugin starts a new daemon when it next needs one.
- The daemon's directory names the bridge build (its path and code), so a session reloaded onto another plugin version starts a new daemon, and the old one exits once its relay is gone. If the old daemon still runs turns, the reloaded plugin keeps driving it instead, so no turn is lost; about 10 seconds after its last turn ends the plugin stops it, and the next request starts the new version's daemon, which resumes the threads. Until then bridge changes of the new version do not apply, and the plugin says so once in the transcript. A failed wait (a reload, or a relay or its recovery restarting) does not end the job: `codex_await` pauses and waits again. A turn that really died with its daemon is marked interrupted by the next daemon's recovery, and a `SendMessage` to it starts a new turn on its thread. - On Windows Node creates a detached process suspended and resumes it only after its creation returns, so a relay or launcher killed in that window (a session that ends as it starts) leaves a `--launch` or `--daemon` process suspended for good, which can neither run nor exit. Each daemon, once at start, ends every `bridge.mjs --launch` or `--daemon` process whose threads have all been suspended since a start over a minute ago.
- A daemon started by plugin 0.2.2 or earlier, which never exits on its own while its session lives, is stopped by a newer daemon that has seen it run no turn for 5 minutes.

## Known limits

- The wrapper agent is defined on `haiku`, because an agent type must name a Claude model; the plugin answers every request of its loop, so that model is never called. Where the engine names the agent's model (its task details), it may say haiku; `codex_list` and `codex_result` show the Codex model.
- If the plugin's `turn.step` hook fails or runs out of time for a wrapper request, its catch handler answers with another `codex_await` call, so the request does not reach haiku. After three completion failures on a finished Codex turn, it ends with the error and the Codex result. Workflow schema runs use `StructuredOutput`; when the engine omits this request-specific tool from `$.tool.list()`, its structured-output enforcement nudge triggers the call on the next step. Codex must return a JSON object matching the requested schema. Non-object replies and `StructuredOutput` tool errors trigger a correction turn on the same Codex thread, with the engine error passed verbatim. The wrapper awaits and resubmits the corrected reply, allowing at most two repair turns per wrapper turn; exhaustion ends with an explicit failure and the last Codex result. Should that fail too, haiku's system prompt tells it to call `codex_await`, call it again on an error, deliver its result unchanged and never compose a message or report of its own. A failure is reported in the transcript's dim plugin line.
- In auto mode the hand-back arrives with the engine's note that auto mode's classifier was unavailable for the agent's work: the classifier judges a model's actions with its request, and the wrapper's steps make no request. Only that classifier may allow `SubagentHandback`, so the plugin cannot allow it itself. The report under the note is the Codex final message, verbatim.
- The final message is passed on whole, however long. Each `message_agent` message is passed on whole up to 20,000 characters; a longer one is cut there. At most 50 messages wait unread per job; nothing else limits two agents messaging each other back and forth.
- `list_agents` knows when a Claude subagent finished only from turns the plugin saw end since it last loaded; after a reload, finished Claude subagents drop off the list until they run again (messaging them by name still works).
- Messages are read only while the job's agent runs; one still unread when the bridge daemon exits is lost.
- A Codex thread is started before the Agent call's subagent; if another plugin then refuses the spawn, that thread stays unused.
- `isolation: "worktree"` on an Agent call does not apply to codex:* agents: Codex runs in the Agent call's `cwd` or the session's. A resume refused with "worktree could not be verified" comes from Claude Code, not the plugin.
- The model is chosen by the agent type alone: the four aliases, no other Codex model id.
- Each Agent call starts a new Codex thread. `SendMessage` continues one; there is no way to attach a new agent to an older thread.
- The plugin API does not tell a tool row whether ctrl+o is expanding it, so the text a `codex_*` call returned is not drawn under its row; `codex_result` shows a job's result.
- The running-jobs line under the prompt is drawn on the terminal only.
- Resuming a thread right after Claude Code restarts can take about 20 seconds while Codex reloads it.
- On Windows, which has no SIGTERM, the daemon stops Codex with its whole process tree by force (`taskkill /T /F`), so Codex runs none of its own cleanup on the way out.
- The hooks plugin API is early access and may change between Claude Code releases.

## Keeping in sync

This is A5 Studio's fork of [SSS135/claude-code-codex-plugin](https://github.com/SSS135/claude-code-codex-plugin). Our patches stay as separate commits on top of upstream, and versions carry an `-a5.<n>` suffix (`1.0.18-a5.1`). To take a new upstream release:

```
git remote add upstream https://github.com/SSS135/claude-code-codex-plugin.git   # once
git fetch upstream --tags
git merge <upstream tag>     # or the release commit, e.g. "1.0.19: ...", when upstream did not tag it
```

Merge, never rebase or force-push: our patch commits keep their history. Resolve conflicts in the merge commit, set the version to the upstream version plus the next `-a5.<n>`, and run the tests below.

## Development

```
claude plugin validate .
claude plugin test .
node --test tests/registry.test.mjs tests/bridge.test.mjs
claude --plugin-dir .
```

`claude plugin test .` takes about 4 minutes, nearly all of it idle, and prints a test file's results only when the whole file is done: silence is not a hang. While the fake relay's output stream is open, each step of the test clock takes about 1 s of real time, so the longest test (the capacity retries) takes about 40 s. Give the whole run a limit of 10 minutes, and a test you run alone at least 90 s.

## What this plugin runs, reads and sends

- Programs. The hooks module starts one program with `$.process.spawn`: the relay, `node scripts/bridge.mjs <codex> <key>`, because the plugin API cannot write to a child's stdin and `codex app-server` speaks JSON-RPC over stdio. The relay runs `codex --version`, then starts the detached daemon (`node scripts/bridge.mjs --launch`, which starts `--daemon`), which runs `codex app-server --listen stdio://`. Codex starts `node scripts/codex-msg` per thread as its `claude_agents` MCP server, so a job can message the session's agents. Hooks also run `node -e "setTimeout(() => {}, <ms>)"` with `$.process.run` as a pause that does not spend the hook's time budget. On Windows the bridge may run `powershell.exe` with `Get-AppxPackage OpenAI.Codex` to find the Codex app's `codex.exe`, runs it once per daemon start to list suspended bridge processes (`Get-CimInstance Win32_Process`, `Get-Process`), and stops Codex and those processes with `taskkill /T /F`. `node` and `codex` come from `nodePath` and `codexPath`, else (node: `/usr/local/bin/node`, then `/opt/homebrew/bin/node`) from PATH (see [Configuration](#configuration)).
- Local git reads. With `trustedHookOwners` set, `git` reads the origin URL and the merged version of a repository's hook file before a job starts. It fetches nothing.
- Network. `$.http.fetch` reaches only the bridge on this machine: the daemon over its Unix socket (where there is none, a `127.0.0.1` port) and the relay's agent registry on a `127.0.0.1` port. The plugin contacts no remote host. Codex itself talks to OpenAI under your Codex login.
- Data sent to Codex, and so to OpenAI: the prompt of a `codex:*` Agent call (header lines removed), `SendMessage` texts to a Codex job, the plugin's own follow-ups (`continue` after a capacity failure, a structured-output correction), and for `list_agents` the session's agent list (name, type, status and the Agent call's short description). No other part of the conversation is sent.
- Conversation read. The `session.append` hook matches only the `note` and `tool-result` doors and only detects structured-output enforcement and `StructuredOutput` errors for Codex wrapper agents in Workflows; every row passes through unchanged. `$.session.messages` reads only a Codex wrapper's own transcript, to see whether its `SubagentHandback` or a relayed `SendMessage` was refused.
- `agent.spawn` acts only on `codex:*` types. Any other spawn passes through unchanged; the plugin then refreshes the agent list `list_agents` answers. The plugin registers the four `codex:*` agent types in `default` permission mode with the tools `codex_await`, `SendMessage` and `SubagentHandback`.
- `tool.check` on `SendMessage` allows only a call the plugin itself made for a wrapper: relaying a Codex job's message, verbatim. Every other `SendMessage` goes to the next decider unchanged.
- Commands Codex runs are bounded by the job's sandbox and approvals (see [Approval modes](#approval-modes)); with `ask`, each escalation is a Claude Code dialog.
- Job scratch. The bridge gives each job a private temporary directory. Workspace-write turns grant that directory explicitly and exclude the app-server’s shared temp paths. When the job is released, the bridge removes its scratch after its running child agents finish. A later turn gets empty scratch. The bridge refuses substituted paths and keeps scratch for resume requests that can still complete after a timeout.
- Credentials. The plugin reads no API key or token; the hooks module reads only `NODE_OPTIONS`, `CODEX_OUTER_SANDBOX`, and `CLAUDE_CONFIG_DIR`, `HOME` and `USERPROFILE` to find its saved jobs, from the environment. `http://codex/...` and `http://bridge/...` are placeholder hosts for requests over the local Unix socket. The registry, and the daemon where it has no Unix socket, listen on `127.0.0.1:<random port>/<random secret>`: a per-process token the bridge creates (`scripts/registry.mjs`, `scripts/bridge.mjs`) that never leaves the machine. Codex authenticates with its own login, which this plugin never reads.

## License

MIT. See [LICENSE](LICENSE).
