import { describe, expect, it } from 'vitest';
import { CaptureError, parseCapture } from '../web/src/lib/capture.js';

const message = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  connectionId: 'c1',
  targetId: 't1',
  direction: 'out',
  time: 1000 + id,
  size: 3,
  kind: 'text',
  payload: `m${id}`,
  truncated: false,
  ...extra,
});

describe('parseCapture', () => {
  it('reads an export: messages in id order, targets and connections, metadata', () => {
    const file = JSON.stringify({
      exportedAt: '2026-12-08T10:00:00.000Z',
      wslog: '0.2.0',
      targets: [{ id: 't1', url: 'ws://localhost:8080', proxyPath: '/p/t1', createdAt: 5, chaos: { latencyMs: 9 } }],
      connections: [{ id: 'c1', targetId: 't1', status: 'closed', openedAt: 1, closeCode: 1000, counts: { in: 1, out: 2, bytesIn: 3, bytesOut: 4 } }],
      messages: [message(2, { injected: true }), message(1, { dropped: true })],
    });
    const capture = parseCapture(file, 'x.json');
    expect(capture).toMatchObject({ name: 'x.json', exportedAt: '2026-12-08T10:00:00.000Z', version: '0.2.0', skipped: 0 });
    expect(capture.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(capture.messages[0]).toMatchObject({ dropped: true });
    expect(capture.messages[1]).toMatchObject({ injected: true });
    expect(capture.targets).toEqual([{ id: 't1', url: 'ws://localhost:8080', proxyPath: '/p/t1', createdAt: 5 }]); // no chaos
    expect(capture.connections[0]).toMatchObject({ id: 'c1', status: 'closed', closeCode: 1000, path: '', counts: { in: 1, out: 2 } });
  });

  it('never keeps `partial`, which would make the dashboard fetch that id from the live server', () => {
    const capture = parseCapture(JSON.stringify({ messages: [message(1, { partial: true })] }), 'x.json');
    expect(capture.messages[0]).not.toHaveProperty('partial');
  });

  it('skips and counts invalid or duplicate entries instead of failing', () => {
    const capture = parseCapture(
      JSON.stringify({
        messages: [message(1), message(1), { ...message(2), direction: 'sideways' }, { ...message(3), payload: 42 }, 'junk', message(4)],
        connections: [{ id: 'c1' }],
        targets: [null],
      }),
      'x.json',
    );
    expect(capture.messages.map((m) => m.id)).toEqual([1, 4]);
    expect(capture.connections).toEqual([]);
    expect(capture.skipped).toBe(4 + 1 + 1);
  });

  it('copies only known fields, so a crafted file cannot add others', () => {
    const capture = parseCapture(JSON.stringify({ messages: [message(1, { __proto__: { evil: true }, onclick: 'x', html: '<b>' })] }), 'x.json');
    expect(Object.keys(capture.messages[0]!).sort()).toEqual(['connectionId', 'direction', 'id', 'kind', 'payload', 'size', 'targetId', 'time', 'truncated']);
  });

  it('explains files that are not exports', () => {
    expect(() => parseCapture('{oops', 'a.json')).toThrow(new CaptureError('a.json is not valid JSON.'));
    expect(() => parseCapture('{"hello":1}', 'b.json')).toThrow(/b.json is not a wslog export/);
    expect(() => parseCapture('[1,2]', 'c.json')).toThrow(/not a wslog export/);
    expect(() => parseCapture('{"messages":[1,2]}', 'd.json')).toThrow(/no messages wslog can read/);
    expect(() => parseCapture('{"messages":[],"targets":{}}', 'e.json')).toThrow(/wrong shape/);
    expect(parseCapture('{"messages":[]}', 'empty.json').messages).toEqual([]);
  });
});
