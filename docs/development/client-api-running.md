# Testing the v1 conversation API

The Android preview uses the Web UI listener, a per-device sign-in and a separate WebSocket connection. The browser uses the legacy conversation protocol for chat and shares the v1 file preview endpoint with native clients. Both transports share the worker notification stream and native history readers. The Web UI's current wire protocol is still available for older tabs.

## Server setup

Build this checkout with Node 24 or newer. Run the resulting bot using the usual [setup](../setup.md) and a separate QiYan home for testing. Enable the Web UI on the same instance. The default port is 9520.

```sh
npm ci
npm --prefix webui-client ci
npm run build
dist/qiyan-bot web-ui start --host 127.0.0.1 --port 9520
```

A foreground bot uses the saved listener setting at startup. A systemd-managed bot can apply it live. A phone can connect over an authenticated tunnel or a private VPN. Never publish the listener or the contents of `<QIYAN_HOME>/data/web-token`.

## Linking Android

Open the authenticated Web UI using an HTTPS origin reachable from the phone. For USB development, run `adb reverse tcp:9520 tcp:9520` and open `http://127.0.0.1:9520` on the host. Under **Linked devices**, choose **Link a phone**. In the app scan the QR or enter the copied pairing code within 60 seconds. Check the origin on the phone. Compare the key fingerprints and choose **Approve** within two minutes only if they match.

**Read only** allows viewing conversations and traces. **Chat & worker controls** also allows sending instructions, uploads, project and upload previews, goals and interrupts. This can give agents substantial power. Both modes exclude browser administration, file browsing and direct shell endpoints. The browser keeps its existing owner token and cookie. Rotating that token leaves linked keys in place. Use **Revoke** or **Revoke all devices** to end device access.

Device endpoints accept JSON POSTs with `X-QiYan-Device: 1`. The owner uses `/api/devices` with actions `list`, `start`, `approve`, `cancel`, `revoke` or `revokeAll`. The invitation contains only the origin and a single-use random code with a format marker. The phone signs the claim using a P-256 key and sends its public key to `/api/device/claim`. After approval it signs a fresh one-minute nonce from `/api/device/challenge` and exchanges it at `/api/device/access` for a 15-minute bearer token. Pairing codes, challenges and bearer tokens are memory-only. Expiry closes the socket and the app reconnects with a new challenge. Signing in renews a 90-day inactivity window. An authenticated device can update its own delivery settings at `/api/device/push` or revoke itself at `/api/device/unlink`.

Keep `<QIYAN_HOME>/data/linked-devices.json` private. It contains public keys, device names, origins, permissions, timestamps and optional push identifiers, mute settings and symmetric preview keys. The server writes it with mode 0600.

## Transport

Use `Authorization: Bearer <token>` on HTTP and on the upgrade to `/ws`. Bad credentials return HTTP 401. A bearer upgrade selects v1 immediately. A browser using query or cookie credentials can opt in with `/ws?protocol=1`. The explicit opt-in lets the old browser receive its immediate sessions push while v1 sockets wait for hello.

Send `{"type":"hello","protocol":1}` first. The server returns welcome and conversations. Subscribe with a typed conversation ID. One socket follows one active conversation. Subscription events carry a subscriptionId. Reconnect within 30 seconds with the subscription ID and last applied sequence. A reset-begin establishes the new sequence baseline when replay is unavailable. After that frame, apply operations in order. Details and retention rules are in [the design](client-api-design.md).

HTTP uses `/api/v1/conversations` for the list. A path ID is `qiyan` or `worker:<nickname>`. Routes below are relative to `/api/v1/conversations/<id>`.

| Method | Path | Input |
| --- | --- | --- |
| GET | /rows | subscriptionId, before and optional limit from 1 to 50 |
| GET | /turns/{turnId}/trace | subscriptionId |
| GET | /preview | Current mappingId and path, optional download=1. Owner or control access required |
| POST | /messages | clientId as UUID and text |
| POST | /interrupt | Empty body |
| POST | /goal | Worker only. requestId as UUID, action, and objective for set |

The server parses `@nickname` for assistant input. A POST body is limited to 256 KiB. HTTP errors include an error object with code and message. A stale cursor calls for a WebSocket refresh. An unavailable history read can be retried. Attention messages are independent of conversation sequence numbers. They support optional short-term replay as described below.

## File previews

Both clients request `GET /api/v1/conversations/<id>/preview?mappingId=...&path=...`. URL-encode the path and the mapping ID from the current conversation. Use `download=1` for attachment disposition. The server derives access from authentication. Changing a query parameter cannot expand access. Redact query strings in proxy logs because these URLs can contain file paths, mapping IDs and browser credentials.

Successful reads return HTTP 200 with the file bytes, `Cache-Control: no-store`, `X-QiYan-Kind` (`text`, `image`, `pdf` or `file`) and `X-QiYan-Truncated` (`0` or `1`). A stale mapping returns 409. Discard previews when changing servers or mappings. Treat an interrupted body as a failed read.

- The owner can stream any readable regular file on the selected host. Browser image, document and download requests use this same route. HTML and SVG retain their sandbox and credential-stripping redirect. The Web UI clips text in its panel at 5 MB. Local owner streams have no fixed cap. SSH owner streams stop at 64 MiB.
- Control devices can preview worker project paths and server-named uploads. The assistant accepts uploads only. The server rejects traversal, hidden project paths, symlinks, hard links and common credential filenames. Local reads exclude configured Firebase files and the private data directory except uploads. Keep other secrets outside accessible projects. A control device can request files even without a link in chat.
- For bounded previews, device text is inert UTF-8, including HTML and SVG source, clipped at a character boundary within 128 KiB. For complete UTF-8 HTML documents, control devices can use `download=1` to receive an inert `application/octet-stream` attachment up to 4 MiB. Images, PDFs and supported archives or office documents are capped at 4 MiB. A lower server limit takes precedence. Oversized binaries return 413 and unsupported binary data returns 415. Remote device reads require the existing SSH connection, Linux `/proc`, `realpath` and GNU `stat` and `base64`.
- With `previewStream: true` in the welcome frame, a control device can request `download=1&stream=1` on the same GET route for complete UTF-8 text, HTML, images, PDFs and supported binary files. The server enforces the configured `ATTACHMENT_MAX_BYTES` limit (20 MiB by default) and the same project and upload restrictions. It returns an inert `application/octet-stream` attachment with `Content-Length`, `X-QiYan-Stream: 1` and `X-QiYan-Truncated: 0`. For a user-requested download, add `save=1` to receive an opaque file attachment, including formats without a preview. This still requires control access and the same file checks. Treat these bytes as untrusted and do not render them. Check the exact byte count before opening or saving. A disconnect, invalid text, SSH failure or loss of access can interrupt a stream after headers have been sent.
- Read-only devices cannot preview or download files.

The server advertises `previewBytes: true` in the v1 welcome frame. For compatibility, older Android builds can still POST a JSON body with `mappingId` and `path` to the same route and receive the scoped JSON response with `kind`, `content` and `truncated`. Older browser tabs can still use the owner-only `/api/raw` alias. New clients should use GET when advertised and never retry a denied request with broader permissions.

## Verification

```sh
npm run generate:client-schema
npm test -- tests/client-api/*.test.ts
npm run check
node --expose-gc --import tsx tests/client-api/memory.ts
```

The memory probe runs four same-process synthetic clients and the server, sends 800 roughly 1 KiB items per worker, and prints the change in heap and resident memory after GC. This includes socket and client overhead. Real long-running provider acceptance and idle CPU measurements remain separate work. To test the Android app without provider credentials, run `node --import tsx tests/client-api/fixture-server.ts` on a development host. It binds only to loopback on port 18765 with synthetic data.

The generated [schema](../../assets/client-api/v1.schema.json) and [examples](../../tests/client-api/fixtures) are copied directly into the Android preview repository for now. The Web UI migration, removal of legacy routes and release tagging are still pending.

## Mobile notifications

Successful worker alerts wait for a final answer and five seconds of idle time. The server checks the current worker mapping, active turn, native status, goal and background task counts. New work cancels the countdown. A provider can resolve a streamed commentary item into a final answer in its terminal snapshot. Empty, folded, commentary-only and manually interrupted turns stay silent. Failures and permission denials are immediate. Repeated completions for one turn are suppressed in a bounded in-memory history. The Web UI continues streaming intermediate messages.

A paired client can include `"delivery":{"mode":"automatic","urgent":false}` in hello. These preferences are saved per pairing. The server advertises `presence: true` in the device welcome and the browser sessions message. Only after that signal, send `{"type":"presence","state":"active"}` on foreground interaction, `heartbeat` every 15 seconds and `idle` on leaving. A device may include its displayed `conversation` in active and heartbeat messages. Each socket can only report its own activity. Browser input remains local. The focused tab goes idle after two minutes without input. Activity expires after 35 seconds without a refresh.

- `automatic` is the default. The most recently used screen takes priority. Suppress alerts for a phone displaying that chat, and while the Web UI is active after the phone's last interaction.
- `phone` requires phone use since the last Web UI interaction or server restart. Closing the phone app leaves the phone selected.
- `always` ignores screen activity. `off` silences all conversation alerts for this pairing.
- `urgent: true` lets failures and blocks through desktop suppression. Quiet hours and conversation mutes still apply.

The server checks presence and registered mutes before sending a socket alert or a Google push. A paired socket suppresses the push only after hello and while it has received a client frame within 50 seconds. Normal Android WebSocket pings keep that window active. A sudden network loss can still delay an alert until replay. An event suppressed for a pairing is also excluded from that pairing's replay. Presence is memory-only. Earlier clients can omit the new fields. Earlier servers need an update for completion filtering and presence routing.

Include the conversation’s `mappingId` in `subscribe` to reject a reused nickname. New servers also include it in cursor-based `attention` events so notification taps can check the original destination.

A client can send an empty `alertsAfter` string in its first hello. Save the `alertCursor` returned on welcome and each attention event. On reconnect, pass the saved cursor in `alertsAfter`. The server sends conversations first and then any retained events for current session mappings. A fresh connection without this option retains the original live-only behavior.

The in-memory ring holds metadata for 128 events. Replay covers gaps of up to 30 minutes while the server is running. Expired or unknown cursors start at the current position. Blocked events report permission denials that have already happened.

Quick replies include `mappingId`. Interrupt actions also send the `activeTurnId` from the session summary as `turnId`. If the mapping or current turn has changed, the endpoint responds with 409. Neither field is required for older clients.

### Optional Google push

See [Android pairing and Google push](../android.md#set-up-fcm-on-the-server) for Firebase registration, server credentials, systemd configuration and a delivery test. The process reads `QIYAN_FCM_CREDENTIALS` and `QIYAN_FCM_ANDROID_CONFIG` when starting the Web UI. QiYan 1.12 rejects these keys in its managed `.env`. A sender without the Android file supports only older project-specific clients.

After a signed device challenge, `/api/device/access` includes the four client settings in `pushConfig` when available. These are the project ID, project number as sender ID, Android app ID and Android API key. The operator should treat these as visible to linked devices. The service account, other app entries and OAuth clients stay on the server. The QR code and browser device list carry no Firebase settings. The phone initializes Firebase on opt-in and registers its installation ID with the sender ID. Changing projects requires a fresh opt-in.

A phone can link several servers. Each pairing has a separate signing key and can send an optional random UUID in `route` at `/api/device/push`. The server saves it with that registration and echoes it in generic and rich FCM data. It selects the phone's local profile and grants no access. Names and colors stay on the phone. Two servers using the same Firebase Android app may see the same installation ID, so operators can correlate that installation. The app only accepts untagged legacy pushes with one linked server. Update all servers before using push with multiple profiles.

FCM receives the installation ID, the optional route and a random event ID with a five-minute TTL. Google can observe project, network and timing metadata. Conversation alerts can also carry a padded, encrypted `box` with `key`, `mappingId` and `kind`. Server addresses and access tokens stay out of the payload. Delivery is best effort.

With a registered installation ID, `/api/device/push` accepts the following options.

- `routing: true` returns a 256-bit `routingKey`. The encrypted box carries just the conversation and event metadata, even when other devices request previews.
- `previews: true` takes precedence and returns a 256-bit `previewKey`. The box can also contain `preview`, a final answer excerpt of up to 160 Unicode code points including the ellipsis.
- Omitting both options preserves generic alerts without a box. Older servers ignore `routing`, and the phone can open the server’s list.

Registration returns keys only over the authenticated connection. Treat the response and the device registry as secrets. Switching modes or changing installations replaces the key. The server pads UTF-8 JSON with spaces to 1152 bytes and uses AES-256-GCM with the newline-separated strings `qiyan-alert-v1`, device ID and event ID as associated data. The unpadded base64url box contains the 12-byte random IV, ciphertext and 16-byte authentication tag in that order.

Live clients request the optional `preview` field on attention events by setting `previews: true` in hello. Replay remains metadata-only. To verify push on a test instance, close the app with background monitoring off and complete a task while the phone is unlocked. Check the server and worker, verify that excerpts appear only with previews enabled, and tap to open the conversation.

## Browser compatibility

The browser test uses a locally cached Playwright Chromium. It loads the built Web UI with a simultaneous v1 socket, sends messages from both clients, checks history and trace rendering, and reloads using the session cookie. Set `QIYAN_TEST_WEBUI_DIR` to a directory containing an older index.html to exercise an existing tab's bundle. Check that the browser test ran, since hosts without Chromium skip it.

```sh
npm test -- tests/client-api/browser.test.ts
```
