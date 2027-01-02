# QiYan Bot

<p align="center">
  <img src="assets/brand/qiyan-logo.png" alt="QiYan logo" width="220">
</p>

QiYan Bot is a single-user, self-hosted, general-purpose personal assistant powered by Codex. It can answer and handle small filesystem tasks directly, or deliberately delegate sustained project work to ordinary, resumable coding-agent sessions — Codex or Claude Code, local or over SSH, or Cursor, locally. Telegram and Slack are implemented and live-tested. Personal WeChat is experimental: it is implemented with automated-test coverage but has not been successfully live-tested. Telegram, Slack, and WeChat can run together behind the same transport-neutral backend.

## One assistant, many project sessions

> **QiYan is both your everyday assistant and your project session manager.** It handles questions, files, and small tasks directly. For sustained or complex work, it starts or resumes the right Codex, Claude Code, or Cursor session, keeps it attached to its real project directory, and helps you steer and track the work from chat.

<p align="center">
  <img src="assets/brand/qiyan-overview.svg" alt="QiYan handles everyday requests directly and manages resumable Codex, Claude Code, and Cursor sessions for complex projects" width="100%">
</p>

Each managed project remains an ordinary, resumable session — a Codex thread, a Claude Code session, or a Cursor agent — in its own project directory. You can unadopt it from QiYan, continue it directly with the same CLI, and adopt it again later without creating a separate worker format.

QiYan keeps the assistant and project workers distinct. The assistant has its own HOME, CODEX_HOME, authentication, instructions, and app-server. Workers use your normal HOME, CODEX_HOME, configuration, credentials, skills, and app-server (or your normal `claude` configuration for a Claude worker, and your `~/.cursor` agent store plus the key from `qiyan-bot cursor-login` for a Cursor worker). Managed membership is explicit: while a session is adopted, QiYan treats its native App Server state and history as authoritative and does not infer whether another client is using it. Call `unadopt_session` before opening or driving that session manually, then adopt it again when QiYan should resume management.

## Codex, Claude Code, and Cursor workers

A worker runs one of four coding agents, chosen per endpoint. Codex workers run `codex app-server`; Claude workers run `qiyan-claude-host`, a persistent supervisor around the Claude Agent SDK that holds one long-lived Claude Code session per worker; Cursor workers run `qiyan-cursor-host`, the same kind of supervisor around `@cursor/sdk`; Pi workers each run their own `pi --mode rpc` with [mypi](https://github.com/mxinO/mypi) installed, and QiYan's extension loaded for turn tracking. All four are managed through the same lifecycle, nickname, and chat tools — create, adopt, send, steer, interrupt, collect, compact, unadopt, archive — so you pick a provider without learning a second workflow.

Endpoints are declared in `<QIYAN_HOME>/endpoints.json`, each with a `provider` (`codex`, `claude`, `cursor`, or `pi`) and a `transport` (`local` or `ssh`); Claude entries may pin a `model` and `effort`, a Cursor entry must pin a `model`, and a Pi entry may pin one as `<provider>/<modelId>`. Remote Claude runs `qiyan-claude-host` inside a persistent per-endpoint tmux runtime and reaches it over an SSH-forwarded Unix socket, so neither an SSH drop nor a QiYan restart terminates a running turn. See the [worker endpoints guide](docs/ssh-workers.md) for the format.

A Claude worker is an ordinary Claude Code session, so it keeps its own scheduling, background tasks, subagents, and `/goal` loop, and QiYan supplies no substitutes. Setting a goal from chat installs Claude's native goal and cancelling clears it; native goal state is not exposed while it runs, so QiYan reports the objective rather than live progress, and `pause_goal`/`resume_goal` have no native equivalent. A mid-turn "steer" is handed to the session's own input queue — the same queue the Claude Code CLI uses when you type while it is working — so it runs after the current turn without interrupting it. Background tasks and subagents a worker starts for itself are shown as a live count beside the Web UI composer; their results arrive as ordinary end-of-turn messages. Archiving a Claude session tombstones it in QiYan while leaving its transcript on disk.

A Cursor worker is a local `@cursor/sdk` agent. Its whole past lives in the SDK's own store rather than in QiYan's, so a worker's history survives QiYan restarting, and an agent you unadopt stays an ordinary Cursor agent. Adopting an existing Cursor agent back is the one lifecycle step that does not work yet: the metadata scan adoption relies on lists threads without a working directory, while Cursor's local agent list is per-workspace, so the scan never finds the agent. Archiving marks the native agent archived, as it does for Codex. Three dials are settable per session and applied on the next turn: `model`, `effort`, and Cursor's own `context_len` (`300k` or `1m` — every `1m` variant is max mode, which changes what a turn costs as well as how much it holds). Each model declares its own effort levels, and a model with no effort parameter refuses the dial rather than recording a setting it would never send. Goals work, by prompt. In Cursor a goal is created and updated by tools the MODEL calls when a prompt explicitly asks, with no client call for either, so `/goal <objective>` in the worker panel (or `set_goal`) sends the worker that line followed by a plain instruction to use its goal tool — not every model reads a bare `/goal` as a command — on the worker's chosen model. `/goal cancel` asks the model to end the goal (it ends as `complete`), and `/goal resume` re-activates a paused one. Each is confirmed by reading the goal back, never assumed, and a command whose turn ends without the goal changing fails with that reason. The goal itself comes from the agent's checkpointed conversation state — the SDK keeps goal tool calls out of its event stream — and is shown live, including one the model set for itself mid-turn. Two differences from Codex: the stored objective is the model's restatement of yours, and there is no pause — Cursor pauses an idle goal by itself. An active goal is continued by the SDK inside QiYan's Cursor host, so after a restart QiYan sends the worker one message to start a lap, as it does for Claude. Context compaction, steer, and interrupt work as they do elsewhere. A turn Cursor fails ends with `This turn failed: <the SDK's reason>.`, after whatever it had already said, and the SDK's diagnostics for it (request ids, why each attempt was retried or given up) are in `<DATA_DIR>/logs/cursor-host.<hostname>.log`.

Cursor reads rules from the project and nowhere else: `<project>/AGENTS.md` and
`<project>/.cursor/rules/*.mdc`. Neither `~/.cursor/rules` nor an `AGENTS.md` in the project's
parent reaches the model -- both are loaded by its rules service and neither is injected, which
was measured rather than assumed. A Cursor endpoint may therefore name a `rules_file`: a `.mdc`
rule with `alwaysApply: true` in its frontmatter (without it Cursor silently ignores the file,
as it does any plain `.md` under `.cursor/rules`, so QiYan refuses both at configuration time).
It is copied verbatim into every project a Cursor worker is CREATED in, under `.cursor/rules/`
and never as `AGENTS.md`, so a project that has its own `AGENTS.md` keeps it and gains the
owner's rules beside it. Adopting or resuming a session copies nothing: the copy is made once,
at creation, before the first turn. A rule already under that name is the project's own and is
never replaced, and the file is never rewritten afterwards -- which also means it stays behind
when the worker is archived or unadopted, deliberately: it is an ordinary project file by then.

The project may be one of your own checkouts, and two consequences follow. That one copied file
is added to the checkout's `.git/info/exclude` -- the exact path, not `.cursor/`, so your own
`.cursor/mcp.json` and your own rules stay visible to `git status` and to `git add` -- which is
local to the clone and never committed or pushed. And your own interactive Cursor sessions in
that repository will apply the rule too, since it is now one of the project's rules.

A symlink would not do: Cursor drops symlinked rule files and symlinked skills whose target
resolves outside `$HOME`.

Cursor endpoints are local only, and a remote one is refused at configuration time rather than at its first turn: the plugin runs beside QiYan and dies with it, and the tmux-supervised remote runtime that remote Claude has does not exist for this provider. Authentication is its own: the SDK accepts a minted user API key and nothing else, so run `qiyan-bot cursor-login` once — the Cursor CLI's own login does not produce one. See [Cursor workers](#cursor-workers) for setup.

Pi endpoints are local only too, and at most one may be configured. Pi workers need mypi (0.3.1 or later) installed in that Pi (`pi install git:github.com/mxinO/mypi@v0.3.2`): its goals, scheduled prompts, background commands and subagents are what a Pi worker has in place of QiYan's own, and QiYan refuses goal commands for a Pi without it. Each worker gets its own `pi --mode rpc` process, started on first use and stopped after 15 idle minutes, unless mypi says it has schedules or background work: then it keeps running, and it is started again after a QiYan restart while it has schedules; its conversation lives in Pi's own session file under `~/.pi/agent/sessions` (or `PI_CODING_AGENT_DIR`), which is also where QiYan reads its history from, so a worker survives both processes restarting. Pi uses your own Pi configuration — providers, credentials, `AGENTS.md`, skills — and runs with `--approve`, so project `.pi/` resources load without a prompt. A goal is mypi's `/goal`: each lap runs as a turn of its own and its answer is delivered like any other, as are the turns a schedule or a finished background command starts. What mypi tells the user (each schedule the model creates, say) is delivered to you as a worker notice. An interrupt stops the run and pauses an active goal; a worker idle with background work reads as active, and an interrupt then stops that work. A dialog that an extension or tool opens is declined, since nobody is there to answer it, and logged as `pi_extension_ui_declined`. A pi's stderr goes to `<DATA_DIR>/logs/pi.<host>.log`.

## Security model

Read this before installing or launching:

- The assistant defaults to `danger-full-access` with approval policy `never`. It can read, write, and execute as your OS user without an interactive confirmation.
- Chat approvals are unsupported. Worker sessions receive no QiYan approval, sandbox, or shell override, so your normal Codex configuration must already be suitable for automatic, non-interactive operation. A remaining permission request is reported as blocked.
- The Telegram adapter accepts only the configured owner and sends only to that owner's private chat. This is not a multi-user service.
- The Slack adapter accepts only the configured owner. Its `xoxp-` user token is read-only by QiYan's code boundary but remains a powerful credential whose search coverage follows the owner's Slack permissions and workspace policy.
- The experimental personal WeChat adapter has not been successfully live-tested. It accepts only the owner authenticated by `weixin-login`; groups, history/search, untranscribed raw voice, and raw video are unsupported.
- The private `.env` is not propagated to assistant or worker child processes, but full filesystem access under the same OS user means QiYan can technically read it. Filesystem isolation requires a dedicated account or container.
- Use a dedicated OS account or container if other same-account processes are outside your trust boundary.

## Requirements

- Linux
- Node.js 24 or newer
- `codex-cli 0.144.4` or newer (the assistant and Codex workers)
- The Claude Code CLI (`claude`) 2.1.220+ **and** the Claude Agent SDK (`npm i -g @anthropic-ai/claude-agent-sdk`) — only if you configure Claude workers. Both are deployment prerequisites rather than bundled dependencies: the SDK resolves a large platform-specific binary from its own package, which no bundler can inline. A Claude endpoint fails closed with an actionable message when either is missing or too old.
- [`cursor-sdk-subagents`](https://github.com/O123O/cursor-sdk-subagents), a wrapper that includes `@cursor/sdk`, plus one `qiyan-bot cursor-login` — only if you configure Cursor workers. Like the Claude SDK this is a deployment prerequisite rather than a bundled dependency. See [Cursor workers](#cursor-workers). A Cursor endpoint fails closed with an actionable message when the SDK or the key is missing.
- For remote workers: OpenSSH client; the remote Linux host needs Node.js 24+, tmux, and, per endpoint provider, either Codex 0.144.4+ or the `claude` CLI 2.1.220+ together with the Claude Agent SDK, plus its own authenticated CLI profile
- At least one chat adapter: Telegram owner credentials, Slack owner/workspace credentials, a managed personal WeChat login, or any combination

## Install

QiYan is distributed through GitHub Releases, not the npm registry. Install the latest release directly:

```bash
npm install --global --prefix "$HOME/.local" --allow-remote=all \
  https://github.com/O123O/qiyan-bot/releases/latest/download/qiyan-bot.tgz
export PATH="$HOME/.local/bin:$PATH"
qiyan-bot --version
```

The Release archive is a bundled runtime with no production dependency tree. For manual digest verification and a no-Git source build, see the [installation guide](docs/installation.md).

Setup guides:

- [Shared Codex and assistant setup](docs/setup.md)
- [Telegram — implemented](docs/chat-apps/telegram.md)
- [Slack — implemented](docs/chat-apps/slack.md)
- [Personal WeChat — experimental](docs/chat-apps/wechat.md)
- [SSH worker endpoints](docs/ssh-workers.md)

### Cursor workers

Cursor workers run on [`cursor-sdk-subagents`](https://github.com/O123O/cursor-sdk-subagents), a wrapper around `@cursor/sdk`. With it, a worker's subagents run in the background, so a message you steer in is answered while they work. The worker can also message, stop, and check on its subagents and resume them in a later turn.

The wrapper also reports background shell commands. While one runs after its turn, the worker stays active, and when it finishes the worker starts a new turn to report the result. That turn opens with a system notice and does not wake the assistant. After a turn is interrupted or fails, finished commands wait and are reported with your next message. Interrupting a worker that has only background commands running stops them. This needs a wrapper release that includes background shell support; `cursor-sdk-subagents check` lists it.

With `cursor-sdk-subagents` 0.2.0 or newer, agent streams travel over HTTP/2 to the agent host Cursor names in its server config, and move to HTTP/1.1 when that host is unavailable. `qiyan-bot cursor-login` then prints `HTTP/2 routing on`. With the stock SDK or an older or disabled wrapper, QiYan forces HTTP/1.1, because the SDK's default HTTP/2 connection loses the end of turns in long conversations. To force HTTP/1.1 with the wrapper too, put `{"agentTransport": false}` in `~/.config/cursor-sdk-subagents/config.json` and restart QiYan.

If you set `CURSOR_SDK_PATH` for an earlier version, remove it first, including from any service drop-in (`systemctl --user cat qiyan-bot.service`). It takes precedence over the wrapper.

Install it beside QiYan, check the install, and log in once. `qiyan-bot cursor-login` prints the SDK it loaded; look for `subagent control on`.

```bash
npm install --global --prefix "$HOME/.local" --allow-remote=all \
  https://github.com/O123O/cursor-sdk-subagents/releases/latest/download/cursor-sdk-subagents.tgz
cursor-sdk-subagents check
qiyan-bot cursor-login
```

Each release includes the `@cursor/sdk` version it was tested with. QiYan finds the wrapper on its own in the global npm prefix QiYan is installed in, or in `~/.local`. Then add a Cursor endpoint with a `model` to the `endpoints` object in `<QIYAN_HOME>/endpoints.json` and restart QiYan. The [endpoint catalog](docs/ssh-workers.md#endpoint-catalog) describes the file, which must have mode 0600:

```json
"cursor-local": {
  "provider": "cursor",
  "transport": "local",
  "model": "composer-2.5",
  "projects_root": "~/qiyan-projects"
}
```

After startup, the journal's `event=cursor_sdk_selected` names the choice (`wrapper`, `stock`, `override`, or a `wrapper_overridden` warning), and `<DATA_DIR>/logs/cursor-host.<hostname>.log` records the path.

To upgrade the wrapper and its SDK together, stop QiYan, run `cursor-sdk-subagents update`, and start QiYan again. `qiyan-bot --update` leaves the wrapper alone. `cursor-sdk-subagents update <version>` installs a specific release, for example to roll back, and `cursor-sdk-subagents smoke` runs a live check against Cursor's servers.

To go back to stock SDK behavior, put `{"enabled": false}` in `~/.config/cursor-sdk-subagents/config.json` and restart QiYan. To load a separate `@cursor/sdk`, set `CURSOR_SDK_PATH` to the absolute path of its `dist/esm/index.js` in QiYan's process environment. For the managed service, add `Environment="CURSOR_SDK_PATH=/path/to/index.js"` under `[Service]` with `systemctl --user edit qiyan-bot.service`; `<QIYAN_HOME>/.env` rejects that key.

## Web UI and Android

After starting QiYan, run `qiyan-bot web-ui start` and open the private sign-in URL. Run `qiyan-bot web-ui status` to retrieve it later. Keep the URL private because it grants owner access.

[Download QiYan for Android](https://github.com/O123O/qiyan-android/releases) and use **Linked devices → Link a phone** in the Web UI. Compare the pairing codes and choose read-only or control access. One APK supports several servers. Chat and live notifications work without Firebase.

For Wi-Fi or VPN access without a domain, [enable phone-only HTTPS](https://github.com/O123O/qiyan-bot/blob/main/docs/android.md#phone-only-https). QiYan generates a private certificate and includes it in the pairing QR code. Keep the owner Web UI on loopback. Requires QiYan 1.13 and Android app 0.7.2 or later.

For alerts while the phone is disconnected, follow the [Android and Firebase Cloud Messaging setup guide](https://github.com/O123O/qiyan-bot/blob/main/docs/android.md). It covers the two JSON files, systemd settings, delivery tests and troubleshooting. QiYan reads the FCM file paths from the process environment. Adding them to QiYan's managed `.env` prevents startup.

## Configure and run

The normal configuration lives in `~/.qiyan-bot/.env`. Create it as an owner-only file (replace the placeholders; never commit this file):

```bash
mkdir -p "$HOME/.qiyan-bot"
chmod 700 "$HOME/.qiyan-bot"
cat > "$HOME/.qiyan-bot/.env" <<'EOF'
TELEGRAM_BOT_TOKEN=replace-with-botfather-token
TELEGRAM_OWNER_ID=123456789
TELEGRAM_DESTINATION_CHAT_ID=123456789
EOF
chmod 600 "$HOME/.qiyan-bot/.env"
```

This is a Telegram example. Slack dotenv setup is in the [Slack guide](docs/chat-apps/slack.md); personal WeChat uses the managed credential created by `qiyan-bot weixin-login`, never an environment token. At least one adapter is required. When multiple adapters are configured, `PRIMARY_CHAT_APP` must be `telegram`, `slack`, or `weixin`. Validate the complete configuration, then authenticate the isolated assistant profile once:

```bash
qiyan-bot config-check
qiyan-bot assistant-login
```

This does not copy or link normal Codex authentication. The assistant starts in `<QIYAN_HOME>/qiyan-workdir`; it does not use the repository or launch directory as user workspace.

Before launching, remember that the assistant is non-interactive `danger-full-access`, while workers must be configured in your normal Codex profile for automatic operation because chat approvals are unsupported.

```bash
qiyan-bot
```

QiYan deliberately runs as a long-lived foreground process; it does not daemonize itself. Successful startup prints a readiness line and keeps the terminal occupied until Ctrl+C, SIGINT, or SIGTERM. Use a process supervisor such as a user systemd service for unattended operation.

On a systemd-based Linux desktop or server, install and start QiYan as an enabled user service after configuration and assistant login:

```bash
qiyan-bot service install
qiyan-bot service status
qiyan-bot service logs
```

The service supervises the same foreground process, so tmux is unnecessary. Other lifecycle actions are `start`, `stop`, `restart`, and `uninstall`. `service status` always points to `service logs`, which reads the latest 100 journal entries even if a stale service-operation lock exists. Runtime journal events report adapter startup, accepted or safely ignored input, assistant turn submission and completion, polling and reconnect failures or recovery, delivery failures, and contained background failures. These events contain bounded metadata only—never message bodies, attachment contents, tokens, or Codex credentials.

`qiyan-bot service install` captures the invoking terminal's exact `PATH` in the managed unit so service mode can find the same executables as a foreground launch. Run it from a normally initialized terminal. Systemd does not source `config.fish`, `.bashrc`, or other shell startup files. If your PATH changes, refresh the snapshot with `qiyan-bot service uninstall` followed by `qiyan-bot service install`; restarting alone keeps the old PATH. The unit contains the captured non-secret PATH plus absolute executable/state paths, while credentials remain in the private `.env` and are never copied into the unit. Installation validates this service-effective configuration rather than temporary shell-only bot variables. An existing unit not marked as QiYan-managed is never overwritten or removed. See the [shared setup guide](docs/setup.md) for user-service path, lingering, and recovery details.

QiYan home is selected by CLI `--home`, then process `QIYAN_HOME`, then `$HOME/.qiyan-bot`. Other settings use CLI, then process environment, then `<QIYAN_HOME>/.env`, then defaults. `QIYAN_HOME` itself is intentionally not allowed inside `.env`.

The defaults are:

- QiYan home: `$HOME/.qiyan-bot`
- assistant workdir: `$HOME/.qiyan-bot/qiyan-workdir`
- data and isolated profile: `$HOME/.qiyan-bot/data`
- session registry: `$HOME/.qiyan-bot/data/sessions.json`
- delegated fallback root: `$HOME/qiyan-projects`

`qiyan-bot --home /private/qiyan`, `--workdir`, `ASSISTANT_WORKDIR`, `DATA_DIR`, `SESSION_REGISTRY_PATH`, and `ASSISTANT_SANDBOX_MODE` override those defaults independently. Use absolute paths for a service. Keep the same home for `config-check`, `assistant-login`, and run. The assistant sandbox override affects only the assistant; it never changes worker policy.

## Direct work and delegated sessions

QiYan reads `assistant-context.json` to translate phrases such as “my Documents” to your real home, because the assistant's shell `~` points to its isolated HOME. Small, personal, one-off, and cross-project tasks are normally done directly with absolute paths.

For sustained coding or project work, QiYan creates or resumes a worker session. It prefers a relevant existing project, a user-specified path, or another semantic user location. Documents is only an example, not a default. If no path is appropriate, the backend exclusively creates `$HOME/qiyan-projects/<nickname>`. It rejects `QIYAN_HOME`, broad roots, state overlap, traversal, symlink redirection, fallback collisions, and directory replacement before dispatch.

QiYan's own replies have no label prefix. Every eligible worker final is automatically delivered as `[nickname] …`, and backend warnings use `[system]`. Only completion metadata for turns QiYan started through `send_to_session` wakes the assistant; direct `/to`, Web UI, and external worker turns do not. The assistant reads the full worker body only when needed. `session-status.json`, `assistant-context.json`, and the registry are generated, read-only state; do not edit them.

QiYan has one active QiYan conversation globally. A follow-up from the same conversation, including attachments, is appended to the active turn via steer — native `turn/steer` for a Codex worker; for a Claude worker it enters the session's own input queue and runs after the current turn; for a Cursor worker it is steered into the running turn or queued by Cursor as a follow-up run, and a steer Cursor hands back fails with that reason rather than being retried. Messages from another conversation wait in durable FIFO order, and every blocked message immediately receives exactly `[system] queued`. The active turn is never interrupted merely to switch conversations.

The backend remembers which adapter and conversation owns the turn and routes replies there automatically. QiYan itself never chooses a chat platform or destination, and output is not broadcast to every configured adapter. `/pass` and `/collect` are ordinary messages that use the same start, `turn/steer`, queue, and recovery paths as any other input; their only special behavior is a backend exactness safeguard when the corresponding worker tool is called.

`adopt_session` preserves an existing session's native cwd and requires it to be natively idle before registration. `unadopt_session` removes it from QiYan without deleting or archiving the underlying thread; use it before manual CLI work because QiYan does not detect concurrent clients or automatically unadopt. `archive_session` archives it — native Codex archive, a durable QiYan tombstone for a Claude session that leaves the transcript on disk, or the native archive flag on a Cursor agent — and removes the QiYan mapping.

Use the `/pass` exactness safeguard when wording must reach a worker unchanged:

```text
tell payments /pass  preserve this leading space
```

Use the `/collect` exactness safeguard when worker finals should bypass assistant summarization:

```text
report payments /collect 3
```

## Assistant instructions and customization

QiYan installs `<assistant-workdir>/AGENTS.md` and records its digest. On every startup, it generates that policy from the packaged instructions plus the optional user-owned `<assistant-workdir>/AGENTS.append.md`, separated by two newlines. Changing or removing the append file safely regenerates an unchanged managed policy; a directly modified or partially missing managed pair is rejected. Put a complete replacement prompt in `AGENTS.override.md`; the bot never reads or modifies that user-owned file, and Codex gives it precedence normally.

QiYan also installs a built-in skill, `<assistant-workdir>/.agents/skills/qiyan-workers/SKILL.md`, which `AGENTS.md` points to. It describes how Codex, Claude, Cursor, and Pi workers differ, how to recover a stuck worker, and the `endpoints.json` format. The file is read-only and is restored to the packaged text on every startup; other skills in that directory are left alone. If QiYan cannot write there, for example because `.agents` is a symlink, it adds the skill's text to `AGENTS.md` and sends a warning.

The assistant also does not inherit home-scoped user skills. Put assistant-only configuration in `<DATA_DIR>/assistant-profile/codex/config.toml`, home skills in `<DATA_DIR>/assistant-profile/home/.agents/skills`, or project-scoped skills in the assistant workdir. Workers continue to use your normal Codex configuration and skills unchanged.

## State and backup

- `<DATA_DIR>/bot.sqlite3`: operations, outbox, events, runtime, observations, and attachment metadata
- `<DATA_DIR>/sessions.json`: registry v3 with assistant identity and generation-safe worker mappings
- `<DATA_DIR>/assistant-profile/`: isolated authentication, configuration, and assistant thread storage
- `<DATA_DIR>/logs/cursor-host.<hostname>.log` (mode 0600, rotated to `.1` at 5 MB, one file per machine since the data directory may be shared): the Cursor host's stderr in full, including the Cursor SDK's own diagnostics (`[AGENT_ERROR_DIAGNOSTICS]` names the request id and failure kind of each attempt it retried or gave up). The journal records only `event=cursor_plugin_stderr`, at most once a minute, because it never takes free text
- `<assistant-workdir>/AGENTS.md`: managed assistant policy
- `<assistant-workdir>/.agents/skills/qiyan-workers/SKILL.md`: mode-0400 built-in worker management skill
- `<assistant-workdir>/AGENTS.append.md`: optional user-owned additions composed into the managed policy on startup
- `<assistant-workdir>/assistant-context.json`: mode-0400 real-home/QiYan-home context
- `<assistant-workdir>/session-status.json`: mode-0400 session dashboard

Stop the process before copying state, and back up the data directory plus external assistant workdir together; the assistant profile contains secrets.

SQLite durability, NFS constraints, database backups, and automatic dashboard-metadata recovery are documented in [SQLite durability and recovery](docs/sqlite.md).

## Attachments and recovery

Inbound files are streamed into a private quota-limited store. Outbound project files are opened beneath a managed root with Linux no-follow checks and snapshotted before upload. Absolute outbound paths, traversal, symlinks, special files, and oversized content are rejected.

Telegram, Slack, and WeChat delivery plus assistant tool effects are durable. Confirmed effects replay receipts; uncertain effects are reconciled against app-server or outbox state and are never blindly repeated. A visible recovery label identifies a mandatory delivery that must be retried after an ambiguous crash. Slack search bodies are transient, bounded, and never written to durable receipts; large results spill only to owner-only service-lifetime temporary JSON files.

## Development

```bash
npm ci
npm run check
RUN_CODEX_INTEGRATION=1 npm test -- tests/integration/app-server.test.ts
RUN_CODEX_INTEGRATION=1 npm test -- tests/integration/mcp-assistant.test.ts
RUN_SLACK_INTEGRATION=1 npm test -- tests/integration/slack-live.test.ts
QIYAN_WEIXIN_LIVE=1 npm test -- tests/integration/weixin-live.test.ts
```

The Slack live test requires dedicated `SLACK_TEST_*` credentials, a designated channel with recent owner fixtures, and an exact `SLACK_TEST_ALLOW_WRITES=TEAM_ID:OWNER_USER_ID` guard. It is skipped by default and writes visible test messages/files.

Source checkouts include a secret-free, localhost-only [SSH worker development fixture](docs/development/ssh-worker-fixture.md) for testing the supported SSH endpoint path.

## Troubleshooting

- Assistant authentication required: stop QiYan, run `qiyan-bot assistant-login`, complete the device flow, and restart. Do not copy the normal profile's `auth.json`.
- `CONFIGURATION_ERROR`: run `qiyan-bot config-check` for dotenv and path validation. Startup separately enforces managed-file guards, registry v3, and state marker 2.
- `CWD_MISMATCH`: the native thread directory differs from the pinned registry path.
- `SESSION_BUSY`: wait, steer the active turn, or explicitly interrupt it.
- `PERMISSION_BLOCKED`: the user's normal worker configuration still requested an approval that chat cannot provide.
- `OPERATION_UNCERTAIN` or `DELIVERY_UNCERTAIN`: inspect status before deciding whether a human-visible retry is safe.
- No Telegram input: verify the numeric owner ID and ensure no second process is polling the same bot token.
- No Slack input: verify owner/workspace IDs, invite QiYan to the channel, mention it once in the thread, and review the [Slack troubleshooting steps](docs/chat-apps/slack.md#troubleshooting-and-revocation).
- No WeChat input: verify the service uses the same home as `weixin-login`, stop competing pollers, and review the [personal WeChat troubleshooting steps](docs/chat-apps/wechat.md#troubleshooting).

Interactive approval UI, multi-user tenancy, and arbitrary remote recipients are deferred.
