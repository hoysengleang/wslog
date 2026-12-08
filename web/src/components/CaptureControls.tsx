import { useRef } from 'react';
import { CaptureError, parseCapture } from '../lib/capture';
import { formatCount, formatDateTime } from '../lib/format';
import { actions, useStore } from '../state/store';
import { IconFolder } from './icons';

/** Read an exported file and show it instead of live traffic. */
export async function loadCaptureFile(file: File): Promise<void> {
  try {
    const capture = parseCapture(await file.text(), file.name);
    actions.openCapture(capture);
    if (capture.skipped) actions.toast(`${formatCount(capture.skipped)} unreadable entries in ${file.name} were skipped`, 'error');
  } catch (err) {
    actions.toast(err instanceof CaptureError ? err.message : `Could not open ${file.name}: ${(err as Error).message}`, 'error');
  }
}

/** `label` shows a full text button; `short` is a top bar button whose text hides on narrow screens like the others. */
export function OpenCaptureButton({ label, short }: { label?: string; short?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className={label || short ? 'btn' : 'btn btn-icon'}
        onClick={() => input.current?.click()}
        title="Open a file saved with Export, to look through it here"
        aria-label={label ?? 'Open a saved capture'}
      >
        <IconFolder />
        {(label ?? short) && <span>{label ?? short}</span>}
      </button>
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        hidden
        data-testid="capture-input"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ''; // so the same file can be opened again
          if (file) void loadCaptureFile(file);
        }}
      />
    </>
  );
}

/** Says a file is shown, not live traffic, with the way back. */
export function CaptureBanner() {
  const capture = useStore((s) => s.capture);
  if (!capture) return null;
  return (
    <div className="banner banner-capture" role="status">
      <span>
        Viewing <strong className="mono">{capture.name}</strong>
        {capture.exportedAt && !Number.isNaN(Date.parse(capture.exportedAt)) && <> · exported {formatDateTime(Date.parse(capture.exportedAt))}</>}
        {capture.version && <> · wslog {capture.version}</>} · {formatCount(capture.count)} messages. Not live.
      </span>
      <button type="button" className="btn btn-small" onClick={actions.closeCapture}>
        Back to live
      </button>
    </div>
  );
}
