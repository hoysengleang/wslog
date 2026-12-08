import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChaosSettings } from '../src/shared/protocol.js';
import { chaosFor, FramePipe, MAX_QUEUED_BYTES, parseChaos, QueueBudget } from '../src/server/proxy/chaos.js';

const OFF: ChaosSettings = { latencyMs: 0, jitterMs: 0, dropPercent: 0, hold: false, direction: 'both' };

function pipe(initial: Partial<ChaosSettings> | undefined, random = () => 0.5) {
  const delivered: string[] = [];
  let settings: ChaosSettings | undefined = initial && { ...OFF, ...initial };
  const p = new FramePipe((data) => delivered.push(String(data)), () => settings, random);
  return {
    pipe: p,
    delivered,
    set(next: Partial<ChaosSettings> | undefined) {
      settings = next && { ...OFF, ...next };
      p.kick();
    },
  };
}

describe('parseChaos', () => {
  it('fills defaults and treats "nothing changes" as off', () => {
    expect(parseChaos({ latencyMs: 200 })).toEqual({ ...OFF, latencyMs: 200 });
    expect(parseChaos({ dropPercent: 12.5, direction: 'in' })).toEqual({ ...OFF, dropPercent: 12.5, direction: 'in' });
    expect(parseChaos({})).toBeUndefined();
    expect(parseChaos({ latencyMs: 0, jitterMs: 0, dropPercent: 0, hold: false })).toBeUndefined();
  });

  it('rejects out-of-range or mistyped values', () => {
    for (const bad of [
      null,
      'x',
      { latencyMs: -1 },
      { latencyMs: 1.5 },
      { latencyMs: 60_001 },
      { jitterMs: '5' },
      { dropPercent: 101 },
      { dropPercent: Number.NaN },
      { hold: 'yes' },
      { direction: 'up' },
      [],
    ]) {
      expect(() => parseChaos(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('applies settings only to the chosen direction', () => {
    const out = { ...OFF, latencyMs: 1, direction: 'out' as const };
    expect(chaosFor(out, 'out')).toBe(out);
    expect(chaosFor(out, 'in')).toBeUndefined();
    expect(chaosFor({ ...out, direction: 'both' }, 'in')).toBeDefined();
    expect(chaosFor(undefined, 'in')).toBeUndefined();
  });
});

describe('FramePipe', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('delivers at once without chaos', () => {
    const { pipe: p, delivered } = pipe(undefined);
    expect(p.push(Buffer.from('a'), false)).toBe('sent');
    expect(delivered).toEqual(['a']);
  });

  it('delays by latency and keeps order even when jitter would reorder', () => {
    // Random values make the first frame's delay the longest.
    const randoms = [0.99, 0, 0];
    const { pipe: p, delivered } = pipe({ latencyMs: 100, jitterMs: 100 }, () => randoms.shift() ?? 0);
    expect(p.push(Buffer.from('1'), false)).toBe('queued');
    p.push(Buffer.from('2'), false);
    p.push(Buffer.from('3'), false);
    vi.advanceTimersByTime(99);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(101); // first frame due at ~200 ms
    expect(delivered).toEqual(['1', '2', '3']);
  });

  it('drops the configured share of frames, except forced ones', () => {
    const { pipe: p, delivered } = pipe({ dropPercent: 50 }, (() => {
      const seq = [0.1, 0.9, 0.4, 0.6];
      return () => seq.shift() ?? 0;
    })());
    const outcomes = ['a', 'b', 'c', 'd'].map((x) => p.push(Buffer.from(x), false));
    expect(outcomes).toEqual(['dropped', 'queued', 'dropped', 'queued']);
    expect(p.push(Buffer.from('forced'), false, true)).toBe('queued');
    vi.runAllTimers();
    expect(delivered).toEqual(['b', 'd', 'forced']);
  });

  it('holds frames until hold is released, then delivers them in order', () => {
    const control = pipe({ hold: true });
    control.pipe.push(Buffer.from('x'), false);
    control.pipe.push(Buffer.from('y'), false);
    vi.advanceTimersByTime(10_000);
    expect(control.delivered).toEqual([]);
    control.set(undefined);
    expect(control.delivered).toEqual(['x', 'y']);
    // Queue empty and chaos off: back to the direct path.
    expect(control.pipe.push(Buffer.from('z'), false)).toBe('sent');
  });

  it('keeps order when chaos is turned off while frames are still queued', () => {
    const control = pipe({ latencyMs: 500 });
    control.pipe.push(Buffer.from('slow'), false);
    control.set(undefined);
    expect(control.pipe.push(Buffer.from('fast'), false)).toBe('queued');
    vi.advanceTimersByTime(500);
    expect(control.delivered).toEqual(['slow', 'fast']);
  });

  it('drops new frames once the held bytes would pass the cap', () => {
    const { pipe: p } = pipe({ hold: true });
    expect(p.push(Buffer.alloc(MAX_QUEUED_BYTES), true)).toBe('queued');
    expect(p.push(Buffer.alloc(1), true)).toBe('dropped');
  });

  it('shares one budget across pipes, and returns bytes on delivery and dispose', () => {
    const budget = new QueueBudget(10);
    const held: ChaosSettings = { ...OFF, hold: true };
    const a = new FramePipe(() => {}, () => held, Math.random, budget);
    const b = new FramePipe(() => {}, () => held, Math.random, budget);
    expect(a.push(Buffer.alloc(6), true)).toBe('queued');
    expect(b.push(Buffer.alloc(5), true)).toBe('dropped'); // 6 + 5 > 10, though b itself holds nothing
    expect(b.push(Buffer.alloc(4), true)).toBe('queued');
    expect(budget.inUse).toBe(10);
    a.dispose();
    expect(budget.inUse).toBe(4);
    let settings: ChaosSettings | undefined = { ...OFF, latencyMs: 5 };
    const c = new FramePipe(() => {}, () => settings, Math.random, budget);
    c.push(Buffer.alloc(3), true);
    expect(budget.inUse).toBe(7);
    settings = undefined;
    vi.advanceTimersByTime(5);
    expect(budget.inUse).toBe(4);
    b.dispose();
    b.dispose(); // twice is harmless
    expect(budget.inUse).toBe(0);
  });

  it('mirrors a close only after queued frames are delivered', () => {
    const { pipe: p, delivered } = pipe({ latencyMs: 300 });
    p.push(Buffer.from('last words'), false);
    const closed = vi.fn();
    p.close(closed);
    vi.advanceTimersByTime(299);
    expect(closed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual(['last words']);
    expect(closed).toHaveBeenCalledOnce();
  });

  it('closes at once while holding, discarding held frames', () => {
    const { pipe: p, delivered } = pipe({ hold: true });
    p.push(Buffer.from('held'), false);
    const closed = vi.fn();
    p.close(closed);
    expect(closed).toHaveBeenCalledOnce();
    vi.runAllTimers();
    expect(delivered).toEqual([]);
  });

  it('after dispose, frames pass straight through (the socket decides) and nothing is queued', () => {
    const { pipe: p, delivered } = pipe({ latencyMs: 100, dropPercent: 100 });
    p.dispose();
    expect(p.push(Buffer.from('late'), false)).toBe('sent');
    expect(delivered).toEqual(['late']);
    expect(p.pending).toBe(0);
  });
});
