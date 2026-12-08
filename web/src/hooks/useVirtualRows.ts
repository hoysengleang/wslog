import { useCallback, useLayoutEffect, useRef, useState } from 'react';

interface Options {
  count: number;
  rowHeight: number;
  overscan?: number;
  /** Keep the view pinned to the newest row while the user is at the bottom. */
  follow: boolean;
  onFollowChange(follow: boolean): void;
}

/**
 * Fixed-height row virtualization: only rows in view (plus overscan) are
 * rendered, so the table stays fast with tens of thousands of messages.
 */
export function useVirtualRows({ count, rowHeight, overscan = 12, follow, onFollowChange }: Options) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    setHeight(el.clientHeight);
    return () => observer.disconnect();
  }, []);

  const totalHeight = count * rowHeight;
  // While following, the position is known: the bottom. Deriving it (instead of reading
  // scrollHeight back and storing it) saves a forced layout and a second render per batch.
  const top = follow ? Math.max(0, totalHeight - height) : scrollTop;

  // Stick to the bottom as rows arrive.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && follow) el.scrollTop = top;
  }, [follow, top]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < rowHeight;
    if (atBottom !== follow) onFollowChange(atBottom);
    // At the bottom while following, `top` is derived; only a position away from it needs storing.
    if (!atBottom || !follow) setScrollTop(el.scrollTop);
  }, [follow, onFollowChange, rowHeight]);

  const scrollToIndex = useCallback(
    (index: number) => {
      const el = ref.current;
      if (!el) return;
      const rowTop = index * rowHeight;
      if (rowTop < el.scrollTop) el.scrollTop = rowTop;
      else if (rowTop + rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = rowTop + rowHeight - el.clientHeight;
    },
    [rowHeight],
  );

  const start = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const end = Math.min(count, Math.ceil((top + height) / rowHeight) + overscan);

  return { ref, onScroll, start, end, totalHeight, scrollToIndex };
}
