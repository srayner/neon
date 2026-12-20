import { describe, expect, it } from 'vitest';
import { DEFAULT_HEARTBEAT_INTERVAL_SECONDS, offlineSince, serverStatus, type OfflineInput } from './offline';

// docs/alerts.md 7.3, H1: the one rule for whether a server is offline, used
// by the scheduled check to open H1 and by the pages to show Online/Offline.

const T0 = new Date('2026-12-19T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

/** Neon started long before; last heartbeat at T0; 5 missed × 60 s = 300 s. */
function input(over: Partial<OfflineInput> = {}): OfflineInput {
  return {
    lastHeartbeatAt: T0,
    createdAt: at(-86400),
    heartbeatIntervalSeconds: 60,
    missedHeartbeats: 5,
    neonStartedAt: at(-3600),
    now: at(0),
    ...over,
  };
}

describe('H1 opens after missed heartbeats × the server interval', () => {
  it.each([
    ['just after a heartbeat', 0, null],
    ['one second before the limit', 299, null],
    ['exactly at the limit', 300, at(300)],
    ['long after the limit', 7200, at(300)],
  ])('%s', (_label, seconds, expected) => {
    expect(offlineSince(input({ now: at(seconds) }))).toEqual(expected);
  });

  it("uses the server's own interval", () => {
    expect(offlineSince(input({ heartbeatIntervalSeconds: 90, now: at(449) }))).toBeNull();
    expect(offlineSince(input({ heartbeatIntervalSeconds: 90, now: at(450) }))).toEqual(at(450));
  });

  // docs/alerts.md 7.1: the setting is read on each call, so a change applies at once.
  it('follows the "missed heartbeats" setting', () => {
    expect(offlineSince(input({ missedHeartbeats: 2, now: at(120) }))).toEqual(at(120));
    expect(offlineSince(input({ missedHeartbeats: 10, now: at(599) }))).toBeNull();
  });
});

describe('H1 counts from the later of the last heartbeat and Neon starting', () => {
  it('does not count heartbeats missed before Neon started', () => {
    // Last heartbeat an hour before a restart of Neon: offline only 300 s after the restart.
    const restarted = { lastHeartbeatAt: at(-3600), neonStartedAt: T0 };
    expect(offlineSince(input({ ...restarted, now: at(299) }))).toBeNull();
    expect(offlineSince(input({ ...restarted, now: at(300) }))).toEqual(at(300));
  });

  it('counts from Neon starting for a server added before it that has never sent a heartbeat', () => {
    const never = { lastHeartbeatAt: null, neonStartedAt: T0 };
    expect(offlineSince(input({ ...never, now: at(299) }))).toBeNull();
    expect(offlineSince(input({ ...never, now: at(300) }))).toEqual(at(300));
  });

  // A new server registers, then sends its first heartbeat: it is not offline in between.
  it('counts from when the server was added, until its first heartbeat', () => {
    const added = { lastHeartbeatAt: null, createdAt: T0, neonStartedAt: at(-86400) };
    expect(offlineSince(input({ ...added, now: at(299) }))).toBeNull();
    expect(offlineSince(input({ ...added, now: at(300) }))).toEqual(at(300));
  });

  it('counts from the last heartbeat when it came after Neon started', () => {
    expect(offlineSince(input({ neonStartedAt: at(-10), now: at(300) }))).toEqual(at(300));
  });
});

// Agents older than 0.6.0 don't send their interval.
describe('H1 for an agent that sent no interval', () => {
  it(`assumes ${DEFAULT_HEARTBEAT_INTERVAL_SECONDS} seconds`, () => {
    const limit = 5 * DEFAULT_HEARTBEAT_INTERVAL_SECONDS;
    expect(offlineSince(input({ heartbeatIntervalSeconds: null, now: at(limit - 1) }))).toBeNull();
    expect(offlineSince(input({ heartbeatIntervalSeconds: null, now: at(limit) }))).toEqual(at(limit));
  });
});

// The pages show the status from the same rule.
describe('serverStatus', () => {
  it('is offline exactly when H1 would be open', () => {
    expect(serverStatus({ ...input({ now: at(299) }), h1Open: false })).toBe('online');
    expect(serverStatus({ ...input({ now: at(300) }), h1Open: false })).toBe('offline');
  });

  // After a restart of Neon the rule waits again, but H1 opened before it is still open.
  it('is offline while H1 is open, even inside the wait after Neon restarted', () => {
    const restarted = input({ lastHeartbeatAt: at(-3600), neonStartedAt: T0, now: at(10) });
    expect(offlineSince(restarted)).toBeNull();
    expect(serverStatus({ ...restarted, h1Open: true })).toBe('offline');
  });
});
