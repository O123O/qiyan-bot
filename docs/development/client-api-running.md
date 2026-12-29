# Testing the v1 conversation API

The Android preview uses the Web UI listener, the same single-owner token, and a separate WebSocket connection. The existing browser still uses the legacy conversation protocol. Both transports share the worker notification stream and native history readers. The Web UI's current wire protocol is still available for older tabs.

## Server setup

Build this checkout with Node 24 or newer. Run the resulting bot using the usual [setup](../setup.md) and a separate QiYan home for testing. Enable the Web UI on the same instance. The default port is 9520.

```sh
npm ci
npm --prefix webui-client ci
npm run build
dist/qiyan-bot web-ui start --host 127.0.0.1 --port 9520
```

A foreground bot uses the saved listener setting at startup. A systemd-managed bot can apply it live. A phone can connect over an authenticated tunnel or a private VPN. Never publish the listener or the contents of `<QIYAN_HOME>/data/web-token`.

## Transport

Use `Authorization: Bearer <token>` on HTTP and on the upgrade to `/ws`. Bad credentials return HTTP 401. A bearer upgrade selects v1 immediately. A browser using query or cookie credentials can opt in with `/ws?protocol=1`. The explicit opt-in lets the old browser receive its immediate sessions push while v1 sockets wait for hello.

Send `{"type":"hello","protocol":1}` first. The server returns welcome and conversations. Subscribe with a typed conversation ID. One socket follows one active conversation. Subscription events carry a subscriptionId. Reconnect within 30 seconds with the subscription ID and last applied sequence. A reset-begin establishes the new sequence baseline when replay is unavailable. After that frame, apply operations in order. Details and retention rules are in [the design](client-api-design.md).

HTTP uses `/api/v1/conversations` for the list. A path ID is `qiyan` or `worker:<nickname>`. Routes below are relative to `/api/v1/conversations/<id>`.

| Method | Path | Input |
| --- | --- | --- |
| GET | /rows | subscriptionId, before and optional limit from 1 to 50 |
| GET | /turns/{turnId}/trace | subscriptionId |
| POST | /messages | clientId as UUID and text |
| POST | /interrupt | Empty body |
| POST | /goal | Worker only. requestId as UUID, action, and objective for set |

The server parses `@nickname` for assistant input. A POST body is limited to 256 KiB. HTTP errors include an error object with code and message. A stale cursor calls for a WebSocket refresh. An unavailable history read can be retried. Attention messages are independent of conversation sequence numbers. They support optional short-term replay as described below.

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

A client can send an empty `alertsAfter` string in its first hello. Save the `alertCursor` returned on welcome and each attention event. On reconnect, pass the saved cursor in `alertsAfter`. The server sends conversations first and then any retained events for current session mappings. A fresh connection without this option retains the original live-only behavior.

The in-memory ring holds metadata for 128 events. Replay covers gaps of up to 30 minutes while the server is running. Expired or unknown cursors start at the current position. There is no cloud relay. Blocked events report permission denials that have already happened.

Quick replies include `mappingId`. Interrupt actions also send the `activeTurnId` from the session summary as `turnId`. If the mapping or current turn has changed, the endpoint responds with 409. Neither field is required for older clients.

## Browser compatibility

The browser test uses a locally cached Playwright Chromium. It loads the built Web UI with a simultaneous v1 socket, sends messages from both clients, checks history and trace rendering, and reloads using the session cookie. Set `QIYAN_TEST_WEBUI_DIR` to a directory containing an older index.html to exercise an existing tab's bundle. Check that the browser test ran, since hosts without Chromium skip it.

```sh
npm test -- tests/client-api/browser.test.ts
```
