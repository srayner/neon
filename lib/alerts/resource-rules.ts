// The resource alert rules that need no database (docs/alerts.md section 6,
// R1 to R3, and section 7.3). resources.ts applies them.

export type ResourceCode = 'R1' | 'R2' | 'R3';

export const RESOURCE_CODES: readonly ResourceCode[] = ['R1', 'R2', 'R3'];

/** One metrics reading, in percent, at the time the agent took it. */
export interface Reading {
  at: Date;
  disk: number;
  memory: number;
  cpu: number;
}

/** Each alert's threshold in percent; null turns it off. */
export interface Thresholds {
  disk: number | null;
  memory: number | null;
  cpu: number | null;
}

const METRIC: Record<ResourceCode, keyof Thresholds> = { R1: 'disk', R2: 'memory', R3: 'cpu' };

export const thresholdOf = (code: ResourceCode, thresholds: Thresholds) => thresholds[METRIC[code]];

/** "92%", "90.4%": one decimal, so a reading just over the threshold doesn't read as equal to it. */
const percent = (value: number) => `${Number(value.toFixed(1))}%`;

export const resourceMessage = (serverName: string, code: ResourceCode, value: number, threshold: number) =>
  `${serverName} ${METRIC[code]} ${percent(value)} (threshold ${percent(threshold)})`;

export type ResourceChange =
  | { action: 'open'; code: ResourceCode; at: Date; message: string }
  | { action: 'resolve'; code: ResourceCode; at: Date };

interface Input {
  serverName: string;
  /**
   * The readings to judge, oldest first, and the ones before them that the
   * rules look back on: those taken after `from` minus the set time, and the
   * latest one at or before it.
   */
  readings: Reading[];
  /** Judge each reading taken at or after this time: the new ones. */
  from: Date;
  thresholds: Thresholds;
  /** How long memory or CPU must stay high (or low) before R2 or R3 changes. */
  highUsageMinutes: number;
  /** The R alerts open now. */
  open: ReadonlySet<ResourceCode>;
}

/**
 * The R alerts to open and resolve, in order, judging each new reading in turn
 * against the current thresholds.
 *
 * - R1 follows each reading: above the threshold opens, at or below resolves.
 * - R2 and R3 change only once every reading for the set time is on the other
 *   side: the latest reading at or before (reading − set time) and every one
 *   after it. Until there is a reading that old, they stay as they are.
 *
 * No readings means no judging, so a server that sends none changes nothing.
 */
export function resourceChanges({ serverName, readings, from, thresholds, highUsageMinutes, open }: Input): ResourceChange[] {
  const sorted = [...readings].sort((a, b) => a.at.getTime() - b.at.getTime());
  const isOpen = new Set(open);
  const changes: ResourceChange[] = [];
  const windowMs = highUsageMinutes * 60_000;

  sorted.forEach((reading, index) => {
    if (reading.at < from) return;

    for (const code of RESOURCE_CODES) {
      const threshold = thresholdOf(code, thresholds);
      if (threshold == null) continue;
      const metric = METRIC[code];
      const above = (r: Reading) => r[metric] > threshold;

      let high: boolean;
      if (code === 'R1') {
        high = above(reading);
      } else {
        // The run of readings that covers the set time, ending at this one.
        const startAt = reading.at.getTime() - windowMs;
        let start = -1;
        for (let i = index; i >= 0; i--) {
          if (sorted[i].at.getTime() <= startAt) {
            start = i;
            break;
          }
        }
        if (start === -1) continue;
        const run = sorted.slice(start, index + 1);
        if (run.every(above)) high = true;
        else if (run.every((r) => !above(r))) high = false;
        else continue;
      }

      if (high && !isOpen.has(code)) {
        isOpen.add(code);
        changes.push({ action: 'open', code, at: reading.at, message: resourceMessage(serverName, code, reading[metric], threshold) });
      } else if (!high && isOpen.has(code)) {
        isOpen.delete(code);
        changes.push({ action: 'resolve', code, at: reading.at });
      }
    }
  });

  return changes;
}

export type ThresholdsValidation =
  | { ok: true; thresholds: Thresholds }
  | { ok: false; errors: Partial<Record<keyof Thresholds, string>> };

/** Each threshold is a whole number from 1 to 99, or null (blank) to turn it off. */
export function validateThresholds(input: unknown): ThresholdsValidation {
  const source = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const errors: Partial<Record<keyof Thresholds, string>> = {};
  const thresholds = {} as Thresholds;

  for (const key of ['disk', 'memory', 'cpu'] as const) {
    const value = source[key];
    if (value === null || value === '') {
      thresholds[key] = null;
    } else if (typeof value !== 'number' || !Number.isInteger(value)) {
      errors[key] = 'Must be a whole number, or blank to turn this alert off.';
    } else if (value < 1 || value > 99) {
      errors[key] = 'Must be from 1 to 99.';
    } else {
      thresholds[key] = value;
    }
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, thresholds };
}
