import { describe, expect, it } from 'vitest';
import { resourceChanges, validateThresholds, type Reading, type ResourceCode, type Thresholds } from './resource-rules';

// docs/alerts.md section 6 (R1 to R3) and section 7.3: which resource alerts
// open and resolve, given the readings Neon has and the new ones.

const T0 = Date.UTC(2026, 11, 20, 14, 0);
const at = (minute: number) => new Date(T0 + minute * 60_000);

/** One reading a minute from `start`, with the same value for every metric unless overridden. */
function series(start: number, values: number[], metric?: keyof Thresholds): Reading[] {
  return values.map((v, i) => ({
    at: at(start + i),
    disk: metric && metric !== 'disk' ? 10 : v,
    memory: metric && metric !== 'memory' ? 10 : v,
    cpu: metric && metric !== 'cpu' ? 10 : v,
  }));
}

const ALL_90: Thresholds = { disk: 90, memory: 90, cpu: 90 };

function judge({
  readings,
  from = readings[0].at,
  thresholds = ALL_90,
  minutes = 10,
  open = [],
}: {
  readings: Reading[];
  from?: Date;
  thresholds?: Thresholds;
  minutes?: number;
  open?: ResourceCode[];
}) {
  return resourceChanges({ serverName: 'atlas', readings, from, thresholds, highUsageMinutes: minutes, open: new Set(open) });
}

/** "open R1 @3" style summaries, so a sequence reads at a glance. */
const summary = (changes: ReturnType<typeof judge>) =>
  changes.map((c) => `${c.action} ${c.code} @${(c.at.getTime() - T0) / 60_000}`);

// R1: follows each reading, with no waiting.
describe('R1 Disk nearly full', () => {
  it('opens on the first reading above the threshold, with its time and values in the message', () => {
    const changes = judge({ readings: series(0, [80, 89, 92.4, 95], 'disk') });
    expect(summary(changes)).toEqual(['open R1 @2']);
    expect(changes[0]).toMatchObject({ message: 'atlas disk 92.4% (threshold 90%)' });
  });

  it('resolves on the first reading at the threshold (at counts as below)', () => {
    const changes = judge({ readings: series(0, [95, 91, 90, 85], 'disk'), open: ['R1'] });
    expect(summary(changes)).toEqual(['resolve R1 @2']);
  });

  it('sends nothing more while open, however many readings stay above', () => {
    expect(judge({ readings: series(0, [91, 99, 95, 99.9], 'disk'), open: ['R1'] })).toEqual([]);
  });

  it('opens for a new server on its first reading (no first-sighting hold-back)', () => {
    expect(summary(judge({ readings: series(0, [93], 'disk') }))).toEqual(['open R1 @0']);
  });
});

// R2 and R3: change only once every reading for the set time is on the other side.
describe.each([
  ['R2', 'memory'],
  ['R3', 'cpu'],
] as const)('%s (%s) waits for the set time', (code, metric) => {
  const others = (codes: string[]) => codes.filter((c) => c.includes(code));

  it('opens only when readings have been above for the whole set time', () => {
    // Above from minute 0; the set time (10 min) is covered at minute 10.
    const changes = judge({ readings: series(0, Array(15).fill(95), metric) });
    expect(others(summary(changes))).toEqual([`open ${code} @10`]);
    expect(changes.find((c) => c.code === code)).toMatchObject({
      message: `atlas ${metric} 95% (threshold 90%)`,
    });
  });

  it('a single reading at or below the threshold restarts the wait', () => {
    // Dip at minute 8: the high run starts again at minute 9.
    const values = [...Array(8).fill(95), 90, ...Array(12).fill(95)];
    expect(others(summary(judge({ readings: series(0, values, metric) })))).toEqual([`open ${code} @19`]);
  });

  it('resolves only when readings have been at or below for the whole set time', () => {
    const values = [...Array(3).fill(95), ...Array(15).fill(90)]; // at the threshold from minute 3
    expect(others(summary(judge({ readings: series(0, values, metric), open: [code] })))).toEqual([`resolve ${code} @13`]);
  });

  it('a single reading above restarts the wait to resolve', () => {
    // Spike at minute 5: the low run starts again at minute 6.
    const values = [...Array(5).fill(50), 95, ...Array(12).fill(50)];
    expect(others(summary(judge({ readings: series(0, values, metric), open: [code] })))).toEqual([`resolve ${code} @16`]);
  });

  it('sends nothing more while open', () => {
    expect(others(summary(judge({ readings: series(0, Array(30).fill(99), metric), open: [code] })))).toEqual([]);
  });

  it('changes nothing until it has a reading as old as the set time (new server)', () => {
    expect(others(summary(judge({ readings: series(0, Array(10).fill(99), metric) })))).toEqual([]);
  });

  it('uses the set time from the alert rules', () => {
    expect(others(summary(judge({ readings: series(0, Array(6).fill(95), metric), minutes: 3 })))).toEqual([
      `open ${code} @3`,
    ]);
  });
});

// Only the new readings are judged; earlier ones are looked back on.
describe('judging new readings against what Neon already has', () => {
  it('a lowered threshold applies to the readings already recorded: opens on the next reading', () => {
    // 20 minutes at 60% CPU already recorded; the threshold is now 50.
    const history = series(0, Array(20).fill(60), 'cpu');
    const next = series(20, [60], 'cpu');
    const changes = judge({ readings: [...history, ...next], from: at(20), thresholds: { ...ALL_90, cpu: 50 } });
    expect(summary(changes)).toEqual(['open R3 @20']);
  });

  it('a raised threshold resolves on the next reading if the set time is already below it', () => {
    const readings = series(0, Array(21).fill(60), 'cpu');
    const changes = judge({ readings, from: at(20), thresholds: { ...ALL_90, cpu: 70 }, open: ['R3'] });
    expect(summary(changes)).toEqual(['resolve R3 @20']);
  });

  it('readings before `from` are never judged themselves', () => {
    // Disk was above at minute 0, but only minute 1 (below) is new.
    expect(judge({ readings: series(0, [95, 50], 'disk'), from: at(1) })).toEqual([]);
  });

  it('a buffered batch is judged in the order taken, at the times taken, whatever order it arrives in', () => {
    const readings = series(0, [50, 95, 96, 40, 97], 'disk').reverse();
    expect(summary(judge({ readings, from: at(0) }))).toEqual(['open R1 @1', 'resolve R1 @3', 'open R1 @4']);
  });

  it('no new readings (server offline) changes nothing', () => {
    const readings = series(0, Array(20).fill(99));
    expect(judge({ readings, from: at(30) })).toEqual([]);
  });
});

describe('thresholds', () => {
  it('a blank threshold turns that alert off and leaves the others working', () => {
    const changes = judge({ readings: series(0, Array(12).fill(99)), thresholds: { disk: null, memory: 90, cpu: null } });
    expect(summary(changes)).toEqual(['open R2 @10']);
  });

  it('each alert reads only its own metric', () => {
    expect(summary(judge({ readings: series(0, Array(12).fill(99), 'cpu') }))).toEqual(['open R3 @10']);
  });

  it.each([
    [{ disk: 1, memory: 99, cpu: 50 }, { disk: 1, memory: 99, cpu: 50 }],
    [{ disk: null, memory: '', cpu: 90 }, { disk: null, memory: null, cpu: 90 }],
  ])('accepts %j', (input, expected) => {
    expect(validateThresholds(input)).toEqual({ ok: true, thresholds: expected });
  });

  it.each([
    ['0', { disk: 0 }, 'Must be from 1 to 99.'],
    ['100', { disk: 100 }, 'Must be from 1 to 99.'],
    ['a fraction', { disk: 90.5 }, 'Must be a whole number, or blank to turn this alert off.'],
    ['text', { disk: '90' }, 'Must be a whole number, or blank to turn this alert off.'],
    ['missing', { disk: undefined }, 'Must be a whole number, or blank to turn this alert off.'],
  ])('rejects %s', (_name, disk, message) => {
    expect(validateThresholds({ memory: 90, cpu: 90, ...disk })).toEqual({ ok: false, errors: { disk: message } });
  });
});
