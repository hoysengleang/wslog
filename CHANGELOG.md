# Changelog

## Unreleased

### Added

- **Light and dark theme switch** in the top bar. It steps through System, Light and Dark; the choice is remembered in the browser, and System follows the OS setting as before.

## 0.2.0

### Added

- **Send and resend.** Send a frame into a live connection from the dashboard: to the server as if your app sent it, or to your app as if the server did. Text or binary (base64). "Resend" on any recorded message fills the send panel with it. Sent frames are recorded with `injected: true` and tagged "sent by wslog". API: `POST /api/connections/:id/send`.
- **Chaos mode.** Per target: delay frames (latency plus jitter; order is kept), drop a share of them, or hold them until released, in one or both directions. Applies to open connections right away and is never saved. Hold stops reading from the held side, so messages and pings wait in the network and heartbeats time out; held messages are recorded when released. Held one way, pings sent the other way are still answered. Delay and drop apply to messages, not to ping/pong. Frames waiting inside wslog (delayed, or sent from the dashboard during a hold) are capped at 32 MiB per direction of a connection and 256 MiB in total; frames past the cap are dropped. Dropped frames are recorded with `dropped: true` and shown struck through. A banner shows while it is on. API: `POST` / `DELETE /api/targets/:id/chaos`.
- **Cut a connection** abruptly, without a close frame (the app sees 1006), from the sidebar, to test reconnect logic. API: `POST /api/connections/:id/close` with `{"mode":"drop"}`, or `{"mode":"close"}` for a clean 1001.
- **Open a capture.** Open a file saved with Export (top bar button, the first screen, or drag and drop) to look through it later or on another machine. Read-only and browser-only; "Back to live" returns to live traffic.
- **`--insecure` / `WSLOG_INSECURE=1`** to proxy `wss://` servers with self-signed or otherwise unverifiable certificates. Without it, a certificate error now says that this flag exists. The dashboard shows "TLS unchecked" while it is on.

### Changed

- `MessageRecord` has two optional flags, `injected` and `dropped`. SQLite stores from 0.1 get a `flags` column added automatically on open.
- `WslogContext` has `proxy` (inject frames, disconnect), and `AppInfo` has `insecureTls`.

## 0.1.2

### Security

- Update `ws` to 8.23.1 for [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) (memory exhaustion through unbounded automatic pong replies).
