import { CHAOS_LIMITS, type ChaosSettings, type Direction } from '../../shared/protocol.js';

export class ChaosError extends Error {}

/**
 * Validate chaos settings from the API. Returns `undefined` when they change
 * nothing (no delay, no drops, no hold): that is "chaos off".
 */
export function parseChaos(input: unknown): ChaosSettings | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ChaosError('Body must be a JSON object');
  const raw = input as Record<string, unknown>;
  const delay = (key: string): number => {
    const value = raw[key] ?? 0;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > CHAOS_LIMITS.maxDelayMs) {
      throw new ChaosError(`${key} must be a whole number from 0 to ${CHAOS_LIMITS.maxDelayMs}`);
    }
    return value;
  };
  const dropPercent = raw.dropPercent ?? 0;
  if (typeof dropPercent !== 'number' || !Number.isFinite(dropPercent) || dropPercent < 0 || dropPercent > 100) {
    throw new ChaosError('dropPercent must be a number from 0 to 100');
  }
  const hold = raw.hold ?? false;
  if (typeof hold !== 'boolean') throw new ChaosError('hold must be true or false');
  const direction = raw.direction ?? 'both';
  if (direction !== 'both' && direction !== 'in' && direction !== 'out') throw new ChaosError('direction must be "both", "in", or "out"');

  const settings: ChaosSettings = { latencyMs: delay('latencyMs'), jitterMs: delay('jitterMs'), dropPercent, hold, direction };
  return settings.latencyMs || settings.jitterMs || settings.dropPercent || settings.hold ? settings : undefined;
}

/** The settings that apply to frames going in `direction`, if any. */
export function chaosFor(settings: ChaosSettings | undefined, direction: Direction): ChaosSettings | undefined {
  return settings && (settings.direction === 'both' || settings.direction === direction) ? settings : undefined;
}

/** What happened to a frame handed to a pipe. */
export type PipeOutcome = 'sent' | 'queued' | 'dropped';

/**
 * Bytes one pipe may hold back (held or delayed frames) before it drops new
 * ones, so holding a busy connection cannot exhaust memory.
 */
export const MAX_QUEUED_BYTES = 32 * 1024 * 1024;

/** Bytes all pipes together may hold back, so many held connections cannot exhaust memory either. */
export const MAX_TOTAL_QUEUED_BYTES = 256 * 1024 * 1024;

/** Queue space shared by every pipe of one proxy. */
export class QueueBudget {
  private used = 0;

  constructor(readonly limit = MAX_TOTAL_QUEUED_BYTES) {}

  take(bytes: number): boolean {
    if (this.used + bytes > this.limit) return false;
    this.used += bytes;
    return true;
  }

  give(bytes: number): void {
    this.used -= bytes;
  }

  get inUse(): number {
    return this.used;
  }
}

interface Queued {
  data: Buffer;
  isBinary: boolean;
  due: number;
}

/**
 * One direction of a proxied connection. Without chaos, frames are delivered
 * at once. With chaos, they may be dropped, delayed, or held; delayed frames
 * keep their order, as they would on a real (TCP) connection.
 */
export class FramePipe {
  private queue: Queued[] = [];
  private queuedBytes = 0;
  /** Due time of the last queued frame, so a shorter random delay never overtakes it. */
  private lastDue = 0;
  private timer: NodeJS.Timeout | undefined;
  private onDrained: (() => void) | undefined;
  private disposed = false;

  constructor(
    private readonly deliver: (data: Buffer, isBinary: boolean) => void,
    private readonly settings: () => ChaosSettings | undefined,
    private readonly random: () => number = Math.random,
    private readonly budget = new QueueBudget(),
  ) {}

  /** `force` skips random drops: for frames a person sent on purpose. */
  push(data: Buffer, isBinary: boolean, force = false): PipeOutcome {
    const chaos = this.disposed ? undefined : this.settings();
    if (!chaos && !this.queue.length) {
      // Also after dispose: `deliver` skips a closed socket, and the frame is recorded as usual, not as a chaos drop.
      this.deliver(data, isBinary);
      return 'sent';
    }
    if (!force && chaos?.dropPercent && this.random() * 100 < chaos.dropPercent) return 'dropped';
    if (this.queuedBytes + data.length > MAX_QUEUED_BYTES || !this.budget.take(data.length)) return 'dropped';

    const jitter = chaos?.jitterMs ? Math.floor(this.random() * (chaos.jitterMs + 1)) : 0;
    const delay = (chaos?.latencyMs ?? 0) + jitter;
    const due = Math.max(this.lastDue, Date.now() + delay);
    this.lastDue = due;
    this.queue.push({ data, isBinary, due });
    this.queuedBytes += data.length;
    this.schedule();
    return 'queued';
  }

  /** Settings changed (e.g. hold released): deliver what is now due. */
  kick(): void {
    this.schedule();
  }

  /**
   * The sending side closed. Run `then` (mirror the close) once queued frames
   * are delivered, as the network would. Held frames are discarded: a close
   * cannot wait for a hold that may never be released.
   */
  close(then: () => void): void {
    if (this.settings()?.hold || !this.queue.length) {
      this.dispose();
      then();
      return;
    }
    this.onDrained = () => {
      this.dispose();
      then();
    };
  }

  /** The receiving side is gone: nothing can be delivered anymore. */
  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = [];
    this.budget.give(this.queuedBytes);
    this.queuedBytes = 0;
    this.onDrained = undefined;
  }

  get pending(): number {
    return this.queue.length;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    if (this.settings()?.hold) return;
    const now = Date.now();
    while (this.queue.length && this.queue[0]!.due <= now) {
      const next = this.queue.shift()!;
      this.queuedBytes -= next.data.length;
      this.budget.give(next.data.length);
      this.deliver(next.data, next.isBinary);
    }
    if (this.queue.length) {
      this.timer = setTimeout(() => this.schedule(), this.queue[0]!.due - now);
    } else {
      this.onDrained?.();
    }
  }
}
