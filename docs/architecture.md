# Architecture

One Node.js process holds the proxy, recorder, storage, and dashboard, so installing wslog is a single command.

```
 your app ──ws──▶  /p/<target>  ──▶ WebSocketProxy ──ws──▶ your server
                                        │
                                        ▼
                                    Recorder ── transforms (masking, plugins)
                                        │
                              ┌─────────┴─────────┐
                              ▼                   ▼
                        MessageStore          EventBus ──▶ LiveHub ──/api/live──▶ dashboard
                   (memory/jsonl/sqlite)                      ▲
                                                              │
                                     REST /api/* ─────────────┘
```

Every message passes through the proxy, which hands a copy to the recorder. The recorder masks it, stores it, and announces it on the event bus; the live hub batches events every 50 ms and streams them to dashboards.

## Layout

```
src/
  shared/          Types and logic used by BOTH server and dashboard
    protocol.ts    Wire types: MessageRecord, ConnectionInfo, LiveEvent, ...
    filter.ts      One filter definition for UI, API, and export
  server/
    app.ts         Composition root: builds and wires everything
    context.ts     WslogContext: what routes and plugins receive
    config.ts      Config type, defaults, validation
    events.ts      Typed event bus
    targets.ts     Target registry + upstream URL building
    connections.ts Connection registry + message rates
    recorder.ts    Frame → masked, stored record (transform pipeline)
    masking.ts     JSON / text / URL masking
    proxy/         WebSocket bridge, header forwarding, chaos (FramePipe: drop/delay/hold per direction)
    storage/       MessageStore interface + memory, JSONL, SQLite
    http/          HTTP server, router, auth, REST API, live hub, static files
    demo/          Fake chat server + bots
    plugins.ts     Plugin interface
  cli/             Argument parsing and the `wslog` binary
  index.ts         Public programmatic API
web/src/
  api/             REST client + live socket with reconnect
  state/store.ts   Single external store (useSyncExternalStore)
  hooks/           Virtualized rows, proxy URL
  lib/capture.ts   Validates exported files opened in the dashboard (never trusted)
  components/      TopBar, Sidebar, Toolbar, TrafficTable, DetailPane, Composer, Chaos, ...
test/              Vitest: proxy, API, storage, masking, CLI, targets, chaos, sending, TLS, capture parsing
e2e/               Playwright: every dashboard flow in a real browser (fixtures.ts starts wslog + a misbehaving server)
```

Rules of thumb:

- Anything that crosses the wire is typed in `src/shared/protocol.ts`. Change it there and both sides fail to compile until they agree.
- Subsystems talk through the `EventBus`, not by calling each other. The live hub, for example, only listens.
- The proxy never blocks on storage or the dashboard; it forwards the frame regardless.

## Extending wslog

### Plugins

```ts
import { createWslog, definePlugin } from 'wslog-proxy';

const dropHeartbeats = definePlugin({
  name: 'drop-heartbeats',
  setup(ctx, api) {
    // Change or drop messages before they are stored (runs after masking).
    api.transform((draft) => (draft.payload === '{"type":"ping"}' ? null : draft));

    // React to events.
    ctx.bus.on('connection', (c) => c.status === 'error' && console.warn(c.error));

    // Add HTTP routes (role: 'admin' for anything that writes).
    ctx.router.get('/api/stats', () => ({ messages: ctx.store.count() }));
  },
});

const wslog = await createWslog({ port: 4000, plugins: [dropHeartbeats] });
await wslog.listen();
```

### Storage backends

Implement `MessageStore` (`src/server/storage/types.ts`) and register it:

```ts
import { registerStore } from 'wslog-proxy';
registerStore('redis', async (path, { maxMessages }) => new RedisStore(path, maxMessages));
// wslog --store redis:localhost:6379
```

### Embedding in tests

```ts
const wslog = await createWslog({ port: 0, logLevel: 'silent' });
const { port } = await wslog.listen();
const target = wslog.ctx.targets.add('ws://localhost:8080');
// connect your client to ws://127.0.0.1:${port}${target.proxyPath}
// assert on wslog.ctx.store.query({ direction: 'out' })
await wslog.close();
```

## Sending and chaos

Each open bridge has two `FramePipe`s, one per direction. Without chaos a pipe sends at once, so the normal path is unchanged. With chaos (read from the target on every frame, so changes apply to open connections), a frame may be dropped, or queued with a due time that never comes before the previous frame's, so frames keep their order. Hold also stops reading from the held side's socket (`ws.pause()`): its frames and pings wait in TCP, unread, so nobody answers the pings and heartbeats time out, as on a frozen network. wslog never answers or suppresses pongs itself, so `ws`'s own pong handling stays as it is. Held both ways, both sockets stop; held one way, only the sending side's, so pings the other way are still answered. Frames that were already read when hold began, and frames sent from the dashboard, queue in the pipe without a timer; on release the pipe delivers them first, then the socket resumes. Closing a connection (or wslog) resumes reading first, so close handshakes do not wait for ws's 30 s timeout. Queued bytes (delayed, or queued during a hold) are capped at 32 MiB per pipe and 256 MiB across all pipes (`QueueBudget`); frames past either cap are dropped, and a send from the dashboard that does not fit is refused with 409. Closing a socket disposes the pipe toward it, so `close()` leaves no queue timers behind. Delay and drop do not apply to ping/pong: each hop (app ↔ wslog, wslog ↔ server) answers pings itself. When one side closes, frames still queued toward the other side are delivered before the close is mirrored; held frames are discarded.

Frames sent from the dashboard (`POST /api/connections/:id/send`) go through the same pipe (delays and hold apply, random drops do not) and are recorded with `injected: true`. Dropped frames are recorded with `dropped: true`. Chaos is set with `POST` / `DELETE /api/targets/:id/chaos`; `POST /api/connections/:id/close` with `{"mode":"drop"}` cuts both sockets without a close frame (1006); `{"mode":"close"}` or no body closes them cleanly (1001). All of these are admin-only.

Opening a capture happens in the browser only: the file is validated by `web/src/lib/capture.ts`, the live stream is disconnected, and going back to live reconnects (its `hello` refills the view). The server never sees the file.

## Roadmap ideas

- Persist connections, not only messages and targets
- Per-target masking rules and payload decoders (protobuf, msgpack)
- Scripted chaos (e.g. drop every Nth frame, close after N seconds)
