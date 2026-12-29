# Handoff: client API and native Android app

Status: 2026-12-29. Design written and reviewed; no code yet. Work continues on a local machine
(one with a usable Android emulator or a phone on USB), on branch `mxin/client-api`.

## Read first

1. `docs/development/client-api-design.md`: the design and the eight-step plan.
2. `docs/development/webui-single-timeline-design.md`: row keys, positions, the parity contract
   and the known limits (§7) the client API builds on.
3. The code the design moves, in this order: `webui-client/src/worker-chat-stream.ts`,
   `webui-client/src/assistant-chat-stream.ts`, `webui-client/src/App.tsx` (the WebSocket handler,
   `loadWorkerPage`, `send`), `src/webui/web-bus.ts`, `src/webui/worker-stream.ts`,
   `src/webui/worker-history-reader.ts`, `src/webui/web-server.ts` (routes and
   `handleWorkerCommand`), `src/webui/web-reads.ts`.

## How we got here

The goal is using QiYan comfortably from an Android phone. Options considered, in order:

- **The vendors' phone apps (Codex, Cursor / Grok Build remote control).** Each reaches only
  sessions started by its own desktop app or CLI. QiYan drives Codex through its own app-server and
  Cursor through the SDK, so the phone would bypass QiYan's routing, show raw provider output,
  and not cover the other providers. Dropped.
- **Slack as a tunnel for a custom app.** Works in principle (QiYan already receives over Socket
  Mode), but needs a user-token Slack app (likely an admin approval), hits Slack's rate limits for
  streaming, and stores everything in Slack history. Dropped.
- **The existing Web UI on the phone over VPN.** Reachable, but not touch- or small-screen
  friendly. A phone layout was started and dropped in favour of a native app.
- **A thin Android WebView shell.** Cheap, and as smooth as Chrome, but keeps every limit of the
  web page, and the owner prefers a native app for the long term.
- **Chosen: a native Android app on a documented client API.** The Web UI's conversation logic
  (merging history with live events, seq gaps, pending sends) lives in the browser today; the
  design moves it to the server so both clients are thin, and the Web UI is migrated first to
  prove the API.

Decisions already made:

- The protocol is defined in zod, with a checked-in JSON Schema and shared fixtures.
- The server keeps no copy of history; it adds only the live rows of open conversations and the
  owner's unacknowledged sends. Target: under 20 MB extra with four conversations open.
- Files, git, exec and uploads stay Web-UI-only for now.
- The Android app lives in its own repository and pins a protocol version.
- Notifications are best-effort while the app is connected; no vendor push service.

## Where things stand

- Branch `mxin/client-api` holds only the two documents. `main` is unchanged.
- The design was reviewed against the code by one reviewer over four rounds (first pass: 3
  blockers, 12 important, 5 minor findings); the final round reported no remaining issues. A new
  session starts a new reviewer; keep that one for the rest of the task.

## Next steps

1. Step 1 of the plan: `src/client-api/protocol.ts` (zod), `z.toJSONSchema` output to
   `assets/client-api/v1.schema.json` with a freshness check in `npm run check`, fixtures under
   `tests/client-api/fixtures/`, bearer auth on HTTP and the WebSocket upgrade, HTTP 401 on a bad
   upgrade, `hello`/`welcome`, the v1 error shape. No Web UI behaviour change.
2. Steps 2 to 7 in order, one PR each, each leaving the Web UI working (it stays on the old
   protocol until step 5).
3. Step 8, the Android app, after step 7, with its own design note in its own repository.

## Local machine setup

QiYan:

- Node 24 or newer. `npm ci` at the repo root and in `webui-client/`.
- `npm run check` is the gate (typecheck, Web UI asset freshness, all tests). `npm test` alone does
  not typecheck.
- Run tests through `scripts/run-tests.mjs` (what `npm test` does); ad-hoc runs leave report files
  that fail a test.
- For manual testing, run a separate QiYan instance with its own `QIYAN_HOME`, its own
  `WEB_PORT`, and a scratch worker. Never point a test at a production instance or its workers.
- The Web UI bundle is built into `assets/webui/index.html` and committed; rebuild it with the
  client build when `webui-client/` changes.

Android (from step 8):

- JDK 17, the Android SDK (command-line tools or Android Studio), Gradle via the wrapper.
- An emulator needs hardware virtualisation (KVM on Linux, the hypervisor framework on macOS);
  without it, use a phone over `adb`.
- Logic and protocol tests run on the JVM against the shared fixtures; screens can be checked with
  screenshot tests (Robolectric with Roborazzi or Paparazzi) without a device.
- The phone reaches QiYan only over the VPN; plan for plain HTTP to the QiYan host on its Web UI
  port, with the bearer token from `<QIYAN_HOME>/data/web-token`, and keep the token out of logs.

## Working rules

- Branches are `mxin/<name>`. Commit with `git commit -S -s`; no AI co-author trailers.
- One PR per plan step, squash-merged.
- One reviewer for the whole task, re-reviewing until clean, for the risky steps (3, 4, 5).
- This repository is public: no internal hostnames, paths, emails or tokens in code, docs or
  fixtures.
