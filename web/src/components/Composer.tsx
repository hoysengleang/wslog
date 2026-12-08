import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { ConnectionInfo } from '../../../src/shared/protocol';
import { api } from '../api/client';
import { displayPath, shortId } from '../lib/format';
import { actions, useStore, type ComposerDraft } from '../state/store';
import { IconSend, IconX } from './icons';

/** Open connections, best match for the draft first: its own connection, then its target's, then the newest. */
function useOpenConnections(draft: ComposerDraft): ConnectionInfo[] {
  const connections = useStore((s) => s.connections);
  return useMemo(
    () =>
      Object.values(connections)
        .filter((c) => c.status === 'open')
        .sort((a, b) => {
          const score = (c: ConnectionInfo) => (c.id === draft.connectionId ? 2 : c.targetId === draft.targetId ? 1 : 0);
          return score(b) - score(a) || b.openedAt - a.openedAt;
        }),
    [connections, draft.connectionId, draft.targetId],
  );
}

/** Send a frame into an open connection, as the app or as the server. Admins only. */
export function Composer({ draft }: { draft: ComposerDraft }) {
  const open = useOpenConnections(draft);
  const chosen = open[0];
  const fallback = draft.connectionId !== undefined && chosen !== undefined && chosen.id !== draft.connectionId;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const panel = useRef<HTMLElement>(null);
  // On a phone the panel opens below the table, out of sight; bring it into view.
  // A block body: newer browsers return a Promise from scrollIntoView, and React would call it as the cleanup.
  useEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  const send = async () => {
    if (!chosen || sending) return;
    setSending(true);
    setError(undefined);
    try {
      const result = await api.send(chosen.id, { direction: draft.direction, payload: draft.payload, kind: draft.kind });
      // Remember the connection used, so the next send goes to the same place.
      actions.updateComposer({ connectionId: chosen.id, targetId: chosen.targetId });
      actions.toast(result.queued ? 'Queued: chaos mode is delaying or holding this direction' : 'Sent');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const formatJson = () => {
    try {
      actions.updateComposer({ payload: JSON.stringify(JSON.parse(draft.payload), null, 2) });
      setError(undefined);
    } catch {
      setError('Not valid JSON, so it cannot be formatted.');
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void send();
    } else if (e.key === 'Escape') {
      actions.closeComposer();
    }
  };

  return (
    <section className="composer" aria-label="Send a message" ref={panel}>
      <div className="composer-head">
        <h2>Send a message</h2>
        <label className="composer-field">
          <span className="muted">on</span>
          <select
            className="input mono"
            aria-label="Connection"
            value={chosen?.id ?? ''}
            disabled={!open.length}
            onChange={(e) => {
              const c = open.find((o) => o.id === e.target.value);
              actions.updateComposer({ connectionId: c?.id, targetId: c?.targetId });
            }}
          >
            {!open.length && <option value="">no open connection</option>}
            {open.map((c) => (
              <option key={c.id} value={c.id}>
                {shortId(c.id)} {displayPath(c.path)}
              </option>
            ))}
          </select>
        </label>
        <div className="segmented" role="group" aria-label="Send to">
          <button
            type="button"
            className={draft.direction === 'out' ? 'active' : ''}
            aria-pressed={draft.direction === 'out'}
            title="The server receives it as if your app sent it"
            onClick={() => actions.updateComposer({ direction: 'out' })}
          >
            ↑ To server
          </button>
          <button
            type="button"
            className={draft.direction === 'in' ? 'active' : ''}
            aria-pressed={draft.direction === 'in'}
            title="Your app receives it as if the server sent it"
            onClick={() => actions.updateComposer({ direction: 'in' })}
          >
            ↓ To app
          </button>
        </div>
        <div className="segmented" role="group" aria-label="Frame type">
          <button type="button" className={draft.kind === 'text' ? 'active' : ''} aria-pressed={draft.kind === 'text'} onClick={() => actions.updateComposer({ kind: 'text' })}>
            Text
          </button>
          <button
            type="button"
            className={draft.kind === 'binary' ? 'active' : ''}
            aria-pressed={draft.kind === 'binary'}
            title="Binary frame; type the bytes as base64"
            onClick={() => actions.updateComposer({ kind: 'binary' })}
          >
            Binary
          </button>
        </div>
        <button type="button" className="btn btn-icon composer-close" onClick={actions.closeComposer} aria-label="Close send panel">
          <IconX />
        </button>
      </div>

      {!open.length && <p className="notice">No connection is open. Connect your app through the proxy URL, then send.</p>}
      {fallback && <p className="notice">Connection {shortId(draft.connectionId!)} is no longer open, so this goes to {shortId(chosen.id)}.</p>}
      {draft.masked && (
        <p className="notice">
          This was filled from a recorded message with masked values (<code>***</code>). They are sent as <code>***</code> unless you replace them.
        </p>
      )}

      <textarea
        className="input mono composer-input"
        aria-label="Message to send"
        placeholder={draft.kind === 'binary' ? 'Bytes as base64, e.g. AAEC/w==' : '{"type":"ping"}'}
        spellCheck={false}
        value={draft.payload}
        onChange={(e) => actions.updateComposer({ payload: e.target.value })}
        onKeyDown={onKeyDown}
        autoFocus
      />

      <div className="composer-foot">
        <span className="muted composer-hint">Ctrl+Enter to send</span>
        {error && (
          <span className="form-error" role="alert">
            {error}
          </span>
        )}
        {draft.kind === 'text' && (
          <button type="button" className="btn btn-small" onClick={formatJson}>
            Format JSON
          </button>
        )}
        <button type="button" className="btn btn-primary btn-small" onClick={() => void send()} disabled={!chosen || sending}>
          <IconSend width={13} height={13} />
          <span>{sending ? 'Sending…' : draft.direction === 'out' ? 'Send to server' : 'Send to app'}</span>
        </button>
      </div>
    </section>
  );
}
