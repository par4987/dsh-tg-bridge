# Manual — dsh-tg-bridge

[Read this in **Español**](MANUAL.md)

> English

## The forum

Every harness session is a thread. What you write in the thread is a prompt for that session; the answer arrives in the same thread, rendered live. With topics enabled, a new session (opened on the PC or created with `/new`) gets its own thread titled after its first message; without topics, everything lives in a single chat and every message carries the title as a header.

Messages arriving while the agent works are not lost: they enter as steering at the next step of the running turn, with a notice in the thread.

Replying to a Telegram message attaches the quote to the prompt — useful to revisit a point of a long answer without copying and pasting.

## Commands

Write them in any thread (they act on that session) or at the chat root (they act on the session `/use` points to).

### `/help`
Also `/start`. One button per command; each opens that command's section from this very manual (shipped with the package), rendered for Telegram, with "⬅️" to go back to the list.

### `/new [path|title]`
Creates a new session:

- **`/new <absolute path>`** — creates it in that folder outright.
- **`/new <title>`** — opens the folder picker (the most recent workspaces plus the configured one); one tap creates the session there, and it is **born named** — its thread opens with the name.
- **`/new`** — asks for the title in the thread (10 min to answer), then continues with the picker. When only one folder is possible (no registry), it creates in the workspace without asking.

### `/ls`
The mapped sessions: short id, title, a green dot when live in this process, 📦 when archived. Sorted by last use.

### `/use <id|prefix>`
Points the chat root at a session: what you write without a thread goes to that session. `/detach` unpoints the root.

### `/models`
**Every** registered model, **organized by provider**: first the provider list (with its count, paged), one tap drills into its models (paged, ◀/▶ arrows, ⬅️ back); one tap on a model pins the route for that session's next request (afterwards the logged header rules again — one tap switches, it does not fight the log). Nothing is silently dropped: the full catalogue walks in pages. With text (`/models glm`) the catalogue is filtered first: only providers and models that match. When the picked model exposes reasoning levels (effort), the picker opens one more step before pinning the route: one button per level, ✅ the current one, ⭐ the adapter default, and "↩️ Provider default" to clear it.

### `/reasoning`
Changes only the current model's reasoning level (effort): opens the level picker the adapter exposes (`ctx.llm.resolveModelInfo`), with ✅ the current one and ⭐ the default. One tap pins it without changing the model; "↩️ Provider default" clears it. When the model exposes no levels, it says so.
### `/usagestats`
The session's tokens: last turn and accumulated, plus context occupancy (`used / window`) when the token-meter is composed.

### `/queue`
The session's inbox: messages waiting for their own turn and steering waiting for the next step.

### `/flush`
Sends the coalescing buffers now — the messages you were assembling with quick consecutive sends.

### `/history [n]`
The session's last `n` exchanges (default 8), read from the durable log. Only sessions live in this process or resumable.

### `/find <text>`
Finds sessions by title or id.

### `/archive` / `/unarchive`
Deletes the session's thread (clearing the thread mapping, keeping title/usage/archived) and `/unarchive` recreates a fresh one — the same semantics as your opencode-tg in private chats, where closing topics does not apply.

**`/unarchive` without an id opens the picker**: the archived sessions, the most active first, up to 8 per page with arrows; one tap wakes that session and recreates its thread. With a text (title or id) the picker filters; with an id or prefix, it wakes that one directly.

With `archiveAfterDays > 0` the deletion is **automatic**: the poll owner sweeps every mapping on each election tick and deletes the threads of sessions idle longer than that many days. The sweep runs only in the leading process (one owner for the deletion) and honors a grace period — a mapping younger than the window is left alone, so `/rebuild` may import old sessions without the next tick deleting their fresh thread.

Writing to an archived session — through the chat root or `/sh` — **revives** it: the flag drops and the thread is recreated. Silence lasts only until someone talks to it again.

### `/kill`
Cancels the session's running turn.

### `/tasks`
The session's durable reminders, from the Schedule subsystem's **Host storage** (`ctx.schedule.list` — no session activation) plus the old ones this bot (or the legacy tool) wrote as session-log events, deduplicated by id. If the profile does not compose Schedule, it says so honestly.

### `/newtask`
The reminder wizard, step by step and persisted (a restart cannot eat it): name → prompt → type (once / daily / weekly / every N minutes) → detail (`2026-12-01 09:00`, `09:00`, `mon 09:00`, or a number) → confirmation. `… cancel` aborts. The draft lives in the bridge's `state.json`, so you resume the wizard where you left it after a restart. The opencode wizard's **project** and **model** steps have no counterpart here: the harness Schedule is per-session — the reminder fires in the session you created it under, with the model that session already has. The reminder is created with the **Host Schedule service** — the same one the model-facing tool uses (`ctx.schedule.create`) — so the Web sees it too, it survives restarts, and it never wakes the session; when it fires, it arrives as one more turn of the session with a `⏰` notice in the thread.

### `/locale es|en`
Switches the bot's language and persists it.

### `/rebuild [days]`
Brings persisted sessions with real activity inside the window (default 7 days, configurable via `rebuildDays`) to Telegram: title from the log (`sessionQuery.readTitle`), fresh thread, mapping. It never duplicates already-mapped sessions and creates at most 12 threads per run, newest first. This is the command for populating the forum with the harness's existing history.

### `/running`
Sessions with a turn in flight in this process.

### `/export`
The session's durable log as a `.jsonl` document (raw events, exported through `sessionQuery.readSession`).

### `/rename [title]`
With a title, pins it through the official `session/title` event with a `user` source — the Web sees it too, and automatic title generation stops rescheduling. The Telegram thread renames with it, and **it follows any rename** — from the app, the Web, or the harness's own derivation: the `session/title` event reaches this bridge and the thread wears what the session wears. **With no argument, it regenerates**: calls the harness's `sessionTitle.refresh`, which unpins the current title and derives a new one (the honest counterpart of opencode's three suggestions — here the service gives you one, the right one).

### `/instructions [add <text> | clear]`
The folder's notes: reads, appends to, or empties `AGENTS.local.md` in the session's cwd — the file the harness re-injects as local instruction for every session in that folder. A semantic shift from opencode (a per-session key/value store): here it is one markdown file shared by the whole project, and every `add` says so.

### `/config [model …]`
Without arguments, the summary that matters on the phone: the default model for new sessions (with its reasoning effort) and the bridge's facts (mode, mirror, decision routing, language, archive window). `/config model` sends the route picker — one tap pins the default for new sessions (`agentDefaultModel.saveSelection`); `/config model <provider>/<model>` does it directly. A session already running keeps its route — that is what `/models` is for.

### `/fork [id]`
Forks the session at its last completed turn — the same cut the Web makes: the child inherits the balanced events up to that `turn/end` (`seed` + `inheritedEventCount`), records the lineage (`isSeeded`, `parentSession`, same cwd), and its thread is born with the first message. Without an argument it forks the thread's session; with an id or prefix, that one. A session with no completed turn is refused honestly.

### `/update`
Compares the installed version with the one published on the repo branch (`update.repo`/`update.branch`, default this plugin's own) and, when a newer one exists, gives the exact install command with the branch commit. The plugin cannot replace its own loaded module: install from the app and restart.

**The three update paths**:
- **SHA pin (current, safest)**: each version is installed by hand; `/update` tells you which one.
- **Branch ref** (`github:par4987/dsh-tg-bridge#master`): `dsh plugin --profile desktop update dsh-tg-bridge` re-resolves to the latest commit without reinstalling the row. Less safe: a push runs on your machine unreviewed.
- **npm package** (the clean path): published with `lib/` already built, `dsh plugin update` takes the latest semver, no `allowBuilds`. Note: the name `dsh-tg-bridge` already exists on npm (another project) — it would need a scope, `@par4987/dsh-tg-bridge`.

### `/goal [text|done|pause|resume|clear|edit <text>]`
The session's durable goal (`ctx.goal` of the harness): no argument shows it (phase, rounds, reason when blocked); with text it is **created**; `done` completes it, `pause`/`resume` pause or resume it, `clear` removes it and `edit <text>` changes its objective. An active goal makes the harness continue in rounds by itself until it completes or hits its cap. When the profile composes no goal subsystem it says so.

### `/todo`
The agent's todo list (the session's latest `todo/write` snapshot): ✅ done, ⏳ in progress, ⬜ pending, with the count. It is the same list the agent writes with its todo tool — here it is read from the phone.

### `/note <text>`
A silent note into the transcript (`agent.inject()`): the agent sees it on its next turn, without waking now.

### `/sh <command>`
Runs the command **directly in the session's folder**, through the harness shell service (`ctx.shell`), without waking the agent: the output reaches the thread and the model never sees it (nothing of it needs to enter the turn's log). The harness shell on Windows is PowerShell — `&&` does not work, use `;`.

**The guard** classifies every command before it runs (it parses, never regexes: it splits on `;` `|` `&&` respecting quotes and resolves aliases):

- **Passes straight through**: read-only commands (`Get-*`, `Test-*`, `ls`, `cat`) and the dev toolchain (`git`, `node`, `pnpm`, `cargo`, `python`...).
- **Asks first**: recoverable but able to cut the service or leave the machine — killing processes, installing software, network calls, remote execution, scheduled tasks. The card **explains what each command does** (what will happen, not just the text) and waits for "Confirm and run".
- **Blocked, no exceptions**: what has no way back — formatting and wiping disks, boot and system recovery, the registry, users and credentials, secrets (`.env`, `.ssh`, browser profiles), defenses (antivirus, firewall, BitLocker), log clearing, and every evasion vector (`iex`, `Invoke-Command`, nested `powershell`/`cmd`, `-EncodedCommand`, `Add-Type`, direct .NET/COM access). Not even a tap runs it.

Deletion is **path-scoped**: `Remove-Item` is allowed inside the project folder and forbidden outside it; deleting the whole project (`.`) or its `.git` asks first. When the profile composes no shell service, the command says so and suggests writing to the agent.

### `/git`
What the agent touched in the session's project: it runs `git status --porcelain` + `git diff --numstat` through the shell service in the session's folder and renders the change list with `+/−` per file. The **"View the diff"** button sends the working diff as a downloadable `.patch`, with an inline preview. It is the project's diff, not the session's — several agents can share it.

### `/diff [filter]`
The project diff split into **hunks**, each with two buttons: **↩️** reverts just that hunk (it applies the inverse patch with <code>git apply -R</code>) and **📝** shows it whole. Between drawing the card and the tap the tree can move: the revert re-reads the diff and acts only when the hunk is still identical (same hash) — when it changed it says so instead of touching lines nobody was looking at. With a filter (`/diff src/`) only hunks of those files show; the complete patch stays in `/git`.

### `/worktree [new <name>]`
The git worktrees of the session's project. Without an argument it lists them, one button per worktree that **opens a new session in that folder** (its thread is born with the first message, like `/projects`); `/worktree new <name>` carves a fresh one (a new branch based on HEAD) and says where it landed — the name is a branch name: letters, digits, dot, dash and slash, no spaces or symbols.

### `/compact`
Manual history compaction through the official seam (`ctx.compaction.compactNow`). The summary lands in the transcript; the Web sees it.

### `/txt <text>`
Answers with free text the question waiting for it (same as tapping "✍️ Other" and typing).

### `/menu`
Button hub: running sessions, projects, models, usage, context, skills, tasks, queue, and help — one tap each. The menu stays; the reply arrives as a new message.

### `/sessions`
The profile's full corpus of root sessions — not just the mapped ones: the ones the bot already mirrors first (ordered by activity), then the ones living only on disk, with their titles. `/use` or `/rebuild` brings any of them.

### `/projects`
The harness's registered workspaces, most recent first. Each carries a "＋" button that opens a session there — the phone way of "start working on that folder".

### `/send <id|prefix> <text>`
Talks to another session without moving the chat root: resolves the id (or prefix) and delivers the text as a prompt — followup or steering depending on whether it is running.

### `/context`
Window occupancy: tokens used against the model's context, percentage, how many compactions the session ran, and the last summary. Past the half, it suggests `/compact`.

### `/usage`
The session's snapshot of right now: model route, state (running/idle), last-turn and accumulated tokens, context occupancy.

### `/load`
The machine load: free disk of the session folder, free RAM and the load average (1/5/15 min) with the CPU count.

### `/clearqueue`
Empties the session's inbox (`agent.inbox.clear()`): every message waiting for the next turn and every steering waiting for the next step is cancelled, durably.

### `/commands [run <name> [args]]`
The commands the harness registered for the session (the profile's own, without a model in between). The list carries one button per command; with arguments, `/commands run <name> …`. The `command/run` → `command/done` cycle lands in the log, same as the Web.

### `/perms`
The session's permission state: current preset (permission presets), approval policy, sandbox mode — with one button per preset to switch them together. It answers "what will the agent ask about", not "what did I pre-approve" (the harness decides per call; there is no saved-rule list).

### `/skills` · `/skill <name> [text]`
`/skills` lists the skills visible to the session's folder, with a button to read one in full. `/skill <name> <text>` hands the agent the skill's content framed as instruction, with your request.

### `/agents`
The profile's agent presets. One tap recomposes the session with that preset (reuses the harness's `agentPresets.select`; refuses sessions that already produced output, same as the Web).

### `/files [path]`
File browser for the session's folder: directories first, with buttons to navigate (and "⬆" to climb); tapping a file sends it as a document (up to 256 KB). Without an argument, it opens the session's folder.

### `/ffind <text>`
Finds files by name from the session's folder — case-insensitive, up to 4 levels, skipping `node_modules`, `.git`, and build output; shows each hit's full path.

### `/taskcancel [id|text]`
Deletes a reminder by id, id prefix, or a chunk of its prompt; with no argument, the last one. It deletes from the **Host storage** first (`ctx.schedule.delete`, no session activation); legacy reminders living as session-log events are deleted with the `schedule/change` delete, as before.

### `/delthread`
Deletes the Telegram thread but keeps the mapping: the session stays alive and its thread is reborn on the next event (unlike `/archive`, which also mutes it until you write).

### `/watch <id|all|off>`
Which sessions the chat mirrors. The default is `all`: every mapped one. `/watch <id|prefix>` watches only that one (the rest go silent — their events stop reaching the phone), `/watch off` watches nothing, `/watch all` returns to the default. Without an argument it shows the selection. The choice persists in `state.json` — a restart keeps it. Archiving always wins: an archived session is never watched, in any mode.

### `/macro save|run|list|del`
Named prompts, to resend to any session from the keyboard:

- `/macro save deploy deploy to production` — stores the prompt under the name `deploy`
- `/macro run deploy` — sends it to the session of the thread (or the one `/use` points at)
- `/macro list` — every saved macro
- `/macro del deploy` — deletes it

The name is case-sensitive and cannot hold spaces. They live in `<stateDir>/macros.json`.

### `/recent`
The latest prompts you sent from this phone (up to 200, persisted in `<stateDir>/recent.json`), each with a **↪️** button that resends it to the session that first received it — the same session, even when it is no longer the chat root. Every prompt the bridge delivers to an agent is recorded: typed ones, `/macro run` ones, and resends from here.

### `/queue`
The session's inbox as an interactive card: pending steering (enters the next step) and pending turns (their own turn), each item carrying five buttons:

- **↑ / ↓** — reorder within its list
- **▶** — bring the item to the front of its list
- **✖** — cancel it (durable: never delivered)
- **✏️** — arm the replacement: the next message in this thread **replaces** that item in the queue (it does not add a new one)
- **✅ Order them so** — applies the arrangement you made to the pending lists (one durable splice per list)

Between the render and the tap the inbox can shift (a turn starts, something gets cancelled): a tap whose item is gone says so instead of acting on another.

### `/dashboard on|off|refresh`
Pins to the session's thread a panel with its state (title, 🔴 running / ⚪ idle, the route when it runs in this process, last-turn and accumulated tokens) and keeps it current with every event — the edit only travels when the text actually changed. `off` removes it, `refresh` redraws it. The pin persists in `<stateDir>/dashboard.json`: it survives restarts. It only lives in a session's thread (never at the root).

### `/log`
The last 10 events of the session's durable log (through `sessionQuery.readSession`): each line is its `seq` and its type. A reading window — it is not the transcript (`/export` carries that).

### `/ci [n|workflow]`
The latest GitHub Actions runs of the configured repo (`ci.repo`, default: this plugin's own), one line per run: state (green/red/yellow), workflow, commit and age, with the short sha linking to the run. `/ci 12` fetches 12; `/ci deploy` filters by workflow. Anonymous for public repos (60/hour per IP); a `GITHUB_TOKEN` in the environment lifts the limit and reaches private repos — the token never enters configuration.

### `/ciwatch [minutes|off]`
A CI subscription for this thread: every N minutes (1–120, default 5 when subscribing) the poll-owning process checks the repo's runs and reports the **new completed** ones here — the cursor lives in `state.json`, so a restart repeats nothing and only what is newer than the subscription counts. `/ciwatch` alone shows it, `off` clears it.
### `/status`
The bot's self-report: mode, profile, poll leadership, mapped and running sessions, chat root. In `parallel` mode it adds the remote client's state — connected/waiting for the gateway/reconnecting — and its counters (cards rendered, answered, delegated, cancelled): the diagnostic for a permission that never reached the phone, in one command.

## Questions and permissions

When the agent asks for a decision — the `ask_user_question` tool, or a permission the profile's policy marks `ask` — the thread gets a card with buttons:

- **Questions**: one card per question; a tap chooses, in multi-select you tap several and confirm; "✍️ Other" arms a free answer: the thread's next message becomes the answer (nothing else reaches the agent).
- **Permissions**: ✅ allow once / ✖ reject. "Always" is harness policy (permission presets), not a chat button — by design, one tap on the phone never institutionalizes a permission.

**Who answers first** (`decisions` in configuration): both decisions travel in a waterfall, and the profile's remote forwarder (wired to the Desktop or Web app) registers before the plugin. With `app-first` (default) the app claims and answers first — the phone only sees what the app delegates. With `phone-first` the bridge jumps ahead (`prepend`) and mirrored sessions ask the phone first; with no tap within `decisionTimeoutMs` (default 2 minutes) the card says "the wait ran out" and the request moves to the app. With **`parallel`** the bridge joins the forwarded-event stream (`$events`) as **one more remote client of the Gateway** — just like the app: permissions and questions reach both surfaces at once, the first tap wins, and the losing surface gets the "answered elsewhere" notice when the other one replies. With no app connected the phone answers alone; with no bot, the app answers alone.

If the question was already answered on the PC, the tap gets "no longer pending" and sends nothing.

## Media

- **Photo**: downloads the largest size, admits it through the harness attachment store, and the model sees it. When the model does not accept images (or there is no store), it stays on disk with its path in the prompt.
- **Document**: text ones (code, config, markdown) ride inline in the prompt up to 100k characters, with a 📄 receipt in the thread; binaries go to the attachment store as a file block, or to disk with their path when the store refuses files.
- **Voice note**: transcribed (when you configured `stt`) and the text becomes the prompt; without `stt`, the bot explains how to enable it. An empty transcription gets a notice and never bothers the agent.
- **Video**: to disk with its path.

## Generated files

When a turn ends, the bridge scans the file paths that appeared in tool calls and results, and delivers the ones the agent created or touched: images as photos, small `.md`/`.txt` as readable messages, the rest as documents. Only from the current turn, only paths that exist.

## Deleted threads and restarts

- Deleting a thread from the phone no longer breaks the bridge: the first send to the dead thread gets "message thread not found", the bridge drops the mapping and retries at the root; the next event rebuilds the thread.
- Restarting the profile loses no sessions: mappings persist in `<stateDir>/state.json` and a persisted session resumes on its first message. A session closed on the PC and not persisted answers with the honest notice from `/ls`.
- Two processes with the bundle (the web and a headless): the `<stateDir>` lock elects one poll owner; the other stays inactive and takes the seat when the owner dies or freezes.

## What was not ported from the opencode bot (and why)

- **`/revert`**: the harness session log is strictly append-only; no truncation or rollback seam exists. The only shadowing is compaction, which replaces a summary rather than undoing a turn.
- **`/mcp`**: MCP clients are per-server composition entries with plugin lifecycles; there is no shared runtime service to list, connect, or disconnect.
- **`/turns`**: no per-turn diff aggregation exists; only the per-write diffs the filesystem tool attaches.
- **`/move`**: a session's `cwd` is fixed at creation; the workspace registry can move the accounting, never the session's own `cwd`.
- **`/bots`, `/release`**: the bridge is one plugin instance per profile; there is no cross-profile bot pool to release anything into.

## Voice — setup

1. **Local**: `stt: { provider: local }` + drop `whisper-cli` and a ggml model into `<stateDir>/stt/` (see the README) + `ffmpeg` on the PATH.
2. **Cloud**: `stt: { provider: openai-compatible, baseUrl: …, model: … }` and the key in the `STT_API_KEY` environment variable (or whichever `apiKeyEnv` names).

## State and privacy

- All bridge state lives in `<stateDir>` (default `~/.dsh-tg-bridge`): mappings, the lock, the poll offset, downloads, and STT binaries. Nothing leaves your machine except what the Telegram bot itself sends.
- The bot token never lands in versioned configuration files: it goes through `token` in your local `cordis.patch.yml` or through `TELEGRAM_BOT_TOKEN`.
- `allowedUsers` is mandatory: a bot without a list answers anyone who finds it, and the bridge refuses to load that way.
