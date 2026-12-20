// The one rule for whether a server is offline (docs/alerts.md 7.3, H1).
// The scheduled check uses it to open H1, and the pages use it to show
// Online or Offline, so the alert and the label can't disagree.

/** Used for agents that don't report their interval (older than 0.6.0). */
export const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 60;

/** When this Neon process started: missed heartbeats count only from then. */
export function neonStartedAt(): Date {
  return new Date(Date.now() - process.uptime() * 1000);
}

export interface OfflineInput {
  lastHeartbeatAt: Date | null;
  /** When Neon added the server: its first contact, until a heartbeat arrives. */
  createdAt: Date;
  heartbeatIntervalSeconds: number | null;
  /** The "missed heartbeats before a server is offline" alert rule. */
  missedHeartbeats: number;
  neonStartedAt: Date;
  now: Date;
}

/**
 * The time the server went offline, or null if it is online. Missed
 * heartbeats are counted from the later of its last heartbeat (or, before
 * its first, when it was added) and Neon's start, so heartbeats Neon wasn't
 * running to receive don't count.
 */
export function offlineSince({
  lastHeartbeatAt,
  createdAt,
  heartbeatIntervalSeconds,
  missedHeartbeats,
  neonStartedAt,
  now,
}: OfflineInput): Date | null {
  const lastContact = lastHeartbeatAt ?? createdAt;
  const from = lastContact > neonStartedAt ? lastContact : neonStartedAt;
  const interval = heartbeatIntervalSeconds ?? DEFAULT_HEARTBEAT_INTERVAL_SECONDS;
  const since = new Date(from.getTime() + missedHeartbeats * interval * 1000);
  return now >= since ? since : null;
}

export type ServerStatus = 'online' | 'offline';

/**
 * What the pages show. Offline while H1 is open, as well as when the rule
 * says so: after a restart of Neon the rule waits for missed heartbeats
 * again, but a server already offline stays offline until its heartbeat
 * resolves H1.
 */
export function serverStatus(input: OfflineInput & { h1Open: boolean }): ServerStatus {
  return input.h1Open || offlineSince(input) ? 'offline' : 'online';
}
