import { useState, type FormEvent } from 'react';
import { CHAOS_LIMITS, type ChaosSettings, type TargetInfo } from '../../../src/shared/protocol';
import { api } from '../api/client';
import { splitTargetUrl } from '../lib/format';
import { actions, useStore } from '../state/store';

const OFF: ChaosSettings = { latencyMs: 0, jitterMs: 0, dropPercent: 0, hold: false, direction: 'both' };

/** "+300 ms ±50, 10% dropped, holding app → server", for badges and the banner. */
export function describeChaos(c: ChaosSettings): string {
  const parts: string[] = [];
  if (c.latencyMs || c.jitterMs) parts.push(`+${c.latencyMs} ms${c.jitterMs ? ` ±${c.jitterMs}` : ''}`);
  if (c.dropPercent) parts.push(`${c.dropPercent}% dropped`);
  if (c.hold) parts.push('holding');
  const scope = c.direction === 'out' ? 'app → server' : c.direction === 'in' ? 'server → app' : 'both ways';
  return `${parts.join(', ')} (${scope})`;
}

/** Inline form under a target row. */
export function ChaosPanel({ target, onClose }: { target: TargetInfo; onClose(): void }) {
  const [form, setForm] = useState<ChaosSettings>(target.chaos ?? OFF);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<ChaosSettings>) => setForm((f) => ({ ...f, ...patch }));

  const run = async (call: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await call();
      actions.toast(done);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const apply = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api.setChaos(target.id, form), 'Chaos settings applied');
  };
  const number = (key: 'latencyMs' | 'jitterMs' | 'dropPercent', label: string, max: number, step = 1) => (
    <label className="chaos-field">
      <span>{label}</span>
      <input
        className="input mono"
        type="number"
        min={0}
        max={max}
        step={step}
        value={form[key]}
        onChange={(e) => set({ [key]: e.target.value === '' ? 0 : Number(e.target.value) })}
      />
    </label>
  );

  return (
    <form className="chaos-panel" onSubmit={apply} aria-label={`Chaos mode for ${target.url}`}>
      <p className="muted chaos-intro">Make this server&apos;s network worse on purpose. Applies to open connections right away. Turned off when wslog restarts.</p>
      <div className="chaos-grid">
        {number('latencyMs', 'Delay (ms)', CHAOS_LIMITS.maxDelayMs)}
        {number('jitterMs', 'Jitter (ms)', CHAOS_LIMITS.maxDelayMs)}
        {number('dropPercent', 'Drop (%)', 100, 0.1)}
        <label className="chaos-field">
          <span>Applies to</span>
          <select className="input" value={form.direction} onChange={(e) => set({ direction: e.target.value as ChaosSettings['direction'] })}>
            <option value="both">Both ways</option>
            <option value="out">App → server</option>
            <option value="in">Server → app</option>
          </select>
        </label>
      </div>
      <label className="chaos-hold">
        <input type="checkbox" checked={form.hold} onChange={(e) => set({ hold: e.target.checked })} />
        <span>Hold: stall the connection (messages and pings wait in the network) until this is turned off</span>
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="chaos-actions">
        <button type="button" className="btn btn-small btn-ghost" onClick={onClose}>
          Cancel
        </button>
        {target.chaos && (
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void run(() => api.clearChaos(target.id), 'Chaos mode off')}>
            Turn off
          </button>
        )}
        <button type="submit" className="btn btn-small btn-warn" disabled={busy}>
          Apply
        </button>
      </div>
    </form>
  );
}

/** One line per target with chaos on, under the top bar, so nobody forgets it is on. */
export function ChaosBanner() {
  const targets = useStore((s) => s.targets);
  const connections = useStore((s) => s.connections);
  const isAdmin = useStore((s) => s.info?.role === 'admin');
  const active = targets.filter((t) => t.chaos);
  if (!active.length) return null;
  return (
    <div className="banner banner-chaos" role="status">
      {active.map((t) => {
        const { host, path } = splitTargetUrl(t.url);
        const open = Object.values(connections).filter((c) => c.targetId === t.id && c.status === 'open').length;
        return (
          <div key={t.id} className="banner-line">
            <span>
              <strong>Chaos mode</strong> on <span className="mono">{host + path}</span>: {describeChaos(t.chaos!)}
              {/* Held frames wait unread in the network, so the table shows nothing new; say why. */}
              {t.chaos!.hold && (
                <span className="muted">
                  {' '}
                  · {open ? `${open} open connection${open === 1 ? '' : 's'} stalled. Held messages appear here when released.` : 'No open connections.'}
                </span>
              )}
            </span>
            {isAdmin && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => api.clearChaos(t.id).catch((err: unknown) => actions.toast((err as Error).message, 'error'))}
              >
                Turn off
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
