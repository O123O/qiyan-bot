# Installation

The supported runtime is Linux with Node.js 24 or newer. Install `codex` separately. QiYan packages are published only as GitHub Release assets; there is no supported npm-registry package.

Before installing, understand that the assistant defaults to non-interactive `danger-full-access` with approvals disabled. Workers use your normal Codex policy unchanged and must support automatic operation because chat approvals are unavailable.

## Install the latest GitHub Release

The Release must exist and expose a nonempty GitHub `sha256:` asset digest. Download and verify the asset before npm installs the local file:

```bash
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

curl -fsSL \
  https://github.com/O123O/qiyan-bot/releases/latest/download/qiyan-bot.tgz \
  -o "$workdir/qiyan-bot.tgz"

digest=$(curl -fsSL https://api.github.com/repos/O123O/qiyan-bot/releases/latest |
  node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const a=JSON.parse(s).assets.find(x=>x.name==="qiyan-bot.tgz");if(!a?.digest)process.exit(1);process.stdout.write(a.digest)})')
test -n "$digest"
test "${digest%%:*}" = sha256
printf '%s  %s\n' "${digest#sha256:}" "$workdir/qiyan-bot.tgz" | sha256sum --check --status

npm install --global --prefix "$HOME/.local" "$workdir/qiyan-bot.tgz"
export PATH="$HOME/.local/bin:$PATH"
qiyan-bot --version
```

Never use bare `npm install -g qiyan-bot`: that asks the npm registry rather than installing the reviewed GitHub asset. The runtime archive contains README, assistant templates, package metadata, and the bundled executable, with no production dependency tree.

## Build from the source archive without Git

This path needs `curl`, `tar`, Node.js 24+, and network access for locked development dependencies. It does not need Git:

```bash
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

curl -fsSL https://github.com/O123O/qiyan-bot/archive/refs/heads/main.tar.gz |
  tar -xz -C "$workdir" --strip-components=1
cd "$workdir"
npm ci
archive=$(npm pack --silent)
npm install --global --prefix "$HOME/.local" "./$archive"
qiyan-bot --version
```

Do not install `main.tar.gz` globally. It is source without `dist/`; `npm ci` and `npm pack` produce the runtime package.

## Update

```bash
qiyan-bot --update
```

The updater locates the Linux global prefix that owns the running executable and installs the latest GitHub Release. It explicitly passes npm's per-command `--allow-remote=all` opt-in, which npm 12 requires for the reviewed GitHub Release URL. It does not need bot/Codex secrets and does not restart a running process. Stop and restart QiYan yourself after success. The updater refuses source checkouts and unfamiliar package layouts.

## Cursor SDK wrapper

Cursor workers use [cursor-sdk-subagents](https://github.com/O123O/cursor-sdk-subagents), which is released the same way and includes a pinned `@cursor/sdk`:

```bash
npm install --global --prefix "$HOME/.local" --allow-remote=all \
  https://github.com/O123O/cursor-sdk-subagents/releases/latest/download/cursor-sdk-subagents.tgz
cursor-sdk-subagents check
qiyan-bot cursor-login
```

QiYan loads `lib/node_modules/cursor-sdk-subagents/dist/index.js` from its own global prefix, then from `~/.local`. `CURSOR_SDK_PATH` in the process environment takes precedence over both, so remove an earlier setting. `qiyan-bot cursor-login` prints which SDK it loaded. To upgrade, stop QiYan, run `cursor-sdk-subagents update`, and start QiYan again. `npm uninstall --global --prefix "$HOME/.local" cursor-sdk-subagents` removes it.

## Uninstall

```bash
npm uninstall --global --prefix "$HOME/.local" qiyan-bot
```

Uninstalling leaves state, assistant authentication, and managed WeChat credentials untouched. Continue with [shared setup](setup.md), then choose the [Telegram adapter](chat-apps/telegram.md), [Slack adapter](chat-apps/slack.md), or [personal WeChat adapter](chat-apps/wechat.md).
