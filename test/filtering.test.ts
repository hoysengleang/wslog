import { describe, expect, it } from 'vitest';
import { createMatcher, type MessageFilter } from '../src/shared/filter.js';
import type { MessageRecord } from '../src/shared/protocol.js';
import { filterMessages, type Filtered } from '../web/src/lib/filtering.js';

const msg = (id: number, payload = `m${id}`): MessageRecord => ({
  id,
  connectionId: id % 3 ? 'a' : 'b',
  targetId: 't',
  direction: id % 2 ? 'out' : 'in',
  time: id,
  size: payload.length,
  kind: 'text',
  payload,
  truncated: false,
});

/** What the dashboard did before: filter everything, every time. */
const full = (messages: MessageRecord[], filter: MessageFilter) => messages.filter(createMatcher(filter));

describe('filterMessages', () => {
  it('only checks new messages when the list just grew, and drops matches that fell off the front', () => {
    const filter: MessageFilter = { q: 'ping' };
    const first = [msg(1, 'ping'), msg(2), msg(3, 'PING 3')];
    const prev: Filtered = { messages: first, filter, result: filterMessages(first, filter) };
    // Appended two, and the client limit dropped the oldest.
    const next = [...first.slice(1), msg(4, 'ping 4'), msg(5)];
    const result = filterMessages(next, filter, prev);
    expect(result.map((m) => m.id)).toEqual([3, 4]);
    expect(result).toEqual(full(next, filter));
  });

  it('takes the fast path: no new match returns the previous result itself, not a recomputed copy', () => {
    const filter: MessageFilter = { q: 'ping' };
    const first = [msg(1, 'ping'), msg(2)];
    const prev: Filtered = { messages: first, filter, result: filterMessages(first, filter) };
    expect(filterMessages([...first, msg(3, 'nothing')], filter, prev)).toBe(prev.result);
    // A different filter object, even with equal contents, is filtered in full.
    expect(filterMessages([...first, msg(3, 'nothing')], { q: 'ping' }, prev)).not.toBe(prev.result);
  });

  it('filters in full when the list was replaced by copies with the same ids (e.g. a reconnect snapshot)', () => {
    const filter: MessageFilter = { q: 'x' };
    const before = [msg(1, 'x'), msg(2, 'x')];
    const prev: Filtered = { messages: before, filter, result: filterMessages(before, filter) };
    // Same ids, new objects, different contents: extending would wrongly keep the old matches.
    const snapshot = [msg(1, 'no'), msg(2, 'no'), msg(3, 'x')];
    expect(filterMessages(snapshot, filter, prev).map((m) => m.id)).toEqual([3]);
  });

  it('agrees with filtering everything, across random appends, drops, prepends, snapshots, clears, and filter changes', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const words = ['ping', 'pong', 'PING', 'data', 'token', ''];
    const filters: MessageFilter[] = [{ q: 'ping' }, { q: 'p', direction: 'out' }, { connectionId: 'b' }, { q: 'zzz' }, {}];
    let nextId = 1;
    let messages: MessageRecord[] = [];
    let filter = filters[0]!;
    let prev: Filtered | undefined;
    for (let step = 0; step < 5000; step++) {
      const r = rnd();
      if (r < 0.6) {
        // live batch: append, then cap at 50
        const batch = Array.from({ length: Math.floor(rnd() * 6) }, () => msg(nextId++, words[Math.floor(rnd() * words.length)]!));
        messages = [...messages, ...batch].slice(-50);
      } else if (r < 0.7 && messages[0]) {
        // older messages loaded in front (ids below the first)
        const firstId = messages[0].id;
        const older = Array.from({ length: Math.min(3, firstId - 1) }, (_, i) => msg(firstId - 3 + i, 'ping old')).filter((m) => m.id > 0);
        messages = [...older, ...messages];
      } else if (r < 0.78) {
        // reconnect snapshot: same ids, new objects
        messages = messages.map((m) => ({ ...m, payload: rnd() < 0.5 ? m.payload : 'ping changed' }));
      } else if (r < 0.82) {
        messages = [];
      } else if (r < 0.9) {
        filter = filters[Math.floor(rnd() * filters.length)]!;
      } else {
        messages = messages.slice(); // new array, same objects
      }
      const result = filterMessages(messages, filter, prev);
      expect(result, `step ${step}`).toEqual(full(messages, filter));
      prev = { messages, filter, result };
    }
  });
});
