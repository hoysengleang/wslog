import { createMatcher, isEmptyFilter, type MessageFilter } from '../../../src/shared/filter.js';
import type { MessageRecord } from '../../../src/shared/protocol.js';

/** A filtered list and what it was computed from, so the next batch can extend it. */
export interface Filtered {
  messages: MessageRecord[];
  filter: MessageFilter;
  result: MessageRecord[];
}

/** Index of the message with this id (ids increase along the list), or -1. */
function indexOfId(messages: MessageRecord[], id: number): number {
  let lo = 0;
  let hi = messages.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midId = messages[mid]!.id;
    if (midId === id) return mid;
    if (midId < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/**
 * `messages` filtered by `filter`. Live traffic only appends (and drops the
 * oldest past the client limit), so when `prev` is the same filter over a list
 * this one only extends, just the new messages are checked. Anything else
 * (a reconnect snapshot, older messages loaded, a capture, a clear) is
 * filtered in full. "Extends" is checked by object identity, not only by id.
 */
export function filterMessages(messages: MessageRecord[], filter: MessageFilter, prev?: Filtered): MessageRecord[] {
  if (isEmptyFilter(filter)) return messages;
  const match = createMatcher(filter);
  const old = prev?.messages;
  const first = messages[0];
  const prevLast = old?.at(-1);
  if (prev && old && prev.filter === filter && first && prevLast) {
    const firstInOld = indexOfId(old, first.id);
    const lastInNew = indexOfId(messages, prevLast.id);
    if (firstInOld !== -1 && old[firstInOld] === first && lastInNew !== -1 && messages[lastInNew] === prevLast) {
      // Matches that fell off the front are dropped; matches among the new messages are added.
      let keepFrom = 0;
      while (keepFrom < prev.result.length && prev.result[keepFrom]!.id < first.id) keepFrom++;
      const kept = keepFrom ? prev.result.slice(keepFrom) : prev.result;
      if (lastInNew === messages.length - 1) return kept;
      const added: MessageRecord[] = [];
      for (let i = lastInNew + 1; i < messages.length; i++) if (match(messages[i]!)) added.push(messages[i]!);
      return added.length ? kept.concat(added) : kept;
    }
  }
  return messages.filter(match);
}
