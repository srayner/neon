import type { ContainerInfo, ContainerStatus } from '@neon/shared';
import type { AlertRules } from './rules';
import {
  extractVersionFromTags,
  isTaskService,
  representativeContainer,
  serviceDisplayName,
  serviceSubjectKey,
} from '@/lib/agent/services';

// The container alert rules, C1 to C7 (docs/alerts.md section 6). Pure: given
// what Neon knew about a server's services and a new container report, it
// returns the alert changes and what Neon now knows. No database, no clock.

/** What Neon knows about one service (a row of service_state). */
export interface ServiceSnapshot {
  key: string;
  name: string;
  /** The service's current container; null once it has none (after C5). */
  containerId: string | null;
  status: ContainerStatus;
  health: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  restartCount: number;
  /** The version the service last ran. */
  runningVersion: string | null;
  /** Crashes within the crash-loop window, oldest first. */
  crashTimes: Date[];
}

export type ContainerConditionCode = 'C1' | 'C2' | 'C3' | 'C4';
export type ContainerEventCode = 'C5' | 'C6' | 'C7';

export type ContainerAlertAction =
  | { type: 'open'; code: ContainerConditionCode; key: string; message: string; at: Date }
  | { type: 'resolve'; code: ContainerConditionCode; key: string; at: Date }
  | { type: 'event'; code: ContainerEventCode; key: string; message: string; at: Date };

export interface ContainerReportInput {
  serverName: string;
  /** Every service Neon knew about on this server. */
  previous: ServiceSnapshot[];
  /** The full container list the agent reported. */
  containers: ContainerInfo[];
  /** The container conditions open for this server. */
  open: { code: ContainerConditionCode; key: string }[];
  rules: AlertRules;
  now: Date;
  /** Neon has never processed this server's containers: send no C6 or C7. */
  firstSighting: boolean;
}

export interface ContainerReportResult {
  /** In the order they happened. */
  actions: ContainerAlertAction[];
  /** What Neon now knows about every service, including removed ones. */
  states: ServiceSnapshot[];
}

const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : null);
const date = (d: string | null) => (d ? new Date(d) : null);
const isUp = (status: ContainerStatus) => status === 'running' || status === 'paused';

/** Why a container stopped, for the C1 message (docs/alerts.md section 6). */
function stopReason(c: ContainerInfo): string {
  if (c.oomKilled) return 'out of memory';
  if (c.stopRequest === 'kill') return 'killed';
  if (c.stopRequest === 'stop') return 'stopped';
  // Never started: a deploy's new container waiting for the old one to go.
  if (!c.finishedAt) return 'stopped';
  if (c.exitCode === 0) return 'exited';
  return c.exitCode == null ? 'crashed' : `crashed (exit code ${c.exitCode})`;
}

/** A finished one-off job: a task service that exited by itself with code 0. */
function isFinishedTask(c: ContainerInfo): boolean {
  return isTaskService(c) && c.exitCode === 0 && c.stopRequest === null && !c.oomKilled;
}

/**
 * How many times the container crashed since Neon last saw it. A crash is an
 * exit nobody asked for: Docker's restart count rising (restart-policy
 * restarts), or a new exit seen while the container is down. Only crashes
 * Neon saw happen count: for a container it hasn't seen before (a first
 * report, a new service, a deploy's new container), its past is not counted.
 */
function crashesSince(c: ContainerInfo, prev: ServiceSnapshot | undefined): number {
  if (prev?.containerId !== c.containerId) return 0;
  const restarts = Math.max(0, c.restartCount - prev.restartCount);
  const newExit =
    !isUp(c.status) &&
    c.finishedAt !== null &&
    ms(c.finishedAt) !== ms(prev.finishedAt) &&
    c.stopRequest === null &&
    !isFinishedTask(c);
  return Math.max(restarts, newExit ? 1 : 0);
}

export function evaluateContainerReport(input: ContainerReportInput): ContainerReportResult {
  const { serverName, rules, now, firstSighting } = input;
  const windowMs = rules.crashLoopWindowMinutes * 60_000;
  const previous = new Map(input.previous.map((s) => [s.key, s]));
  const open = new Set(input.open.map((o) => `${o.code}|${o.key}`));
  const actions: ContainerAlertAction[] = [];
  const isOpen = (code: ContainerConditionCode, key: string) => open.has(`${code}|${key}`);
  const openAlert = (code: ContainerConditionCode, key: string, message: string, at: Date) => {
    if (isOpen(code, key)) return;
    open.add(`${code}|${key}`);
    actions.push({ type: 'open', code, key, message, at });
  };
  const resolve = (code: ContainerConditionCode, key: string, at: Date) => {
    if (!open.delete(`${code}|${key}`)) return;
    actions.push({ type: 'resolve', code, key, at });
  };

  const groups = new Map<string, ContainerInfo[]>();
  for (const c of input.containers) {
    const key = serviceSubjectKey(c);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }

  const states: ServiceSnapshot[] = [];
  for (const [key, containers] of groups) {
    const c = representativeContainer(containers)!;
    const prev = previous.get(key);
    const name = serviceDisplayName(c);
    const label = `${name} on ${serverName}`;
    const up = isUp(c.status);
    const version = extractVersionFromTags(c.imageTags);
    const startedAt = date(c.startedAt);
    const finishedAt = date(c.finishedAt);

    if (!prev && !firstSighting) {
      actions.push({ type: 'event', code: 'C6', key, message: `New container on ${serverName}: ${name}`, at: startedAt ?? now });
    }

    // C2: crashes within the window, including ones between two reports.
    const crashes = crashesSince(c, prev);
    const crashTimes = [...(prev?.crashTimes ?? []), ...Array<Date>(crashes).fill(finishedAt ?? now)].filter(
      (t) => t.getTime() > now.getTime() - windowMs,
    );
    if (crashes > 0 && crashTimes.length >= rules.crashLoopCount) {
      openAlert(
        'C2',
        key,
        `${label} is crash-looping: ${crashTimes.length} crashes in ${rules.crashLoopWindowMinutes} minutes`,
        crashTimes.at(-1)!,
      );
    }

    // C1: a running service stopped. Not raised during a crash loop, or for
    // a one-off job that finished.
    // A service back after C5 was not running: its return is not a restart.
    if (prev?.containerId && isUp(prev.status)) {
      const quiet = isOpen('C2', key) || isFinishedTask(c);
      const restarted =
        up && (prev.containerId !== c.containerId || ms(prev.startedAt) !== ms(startedAt));
      if (!up && !quiet) {
        openAlert('C1', key, `${label} is down: ${stopReason(c)}`, finishedAt ?? now);
      } else if (restarted && !quiet) {
        // It stopped and started again between two reports: still a stop. A
        // running container's exit code is reset, so only a restart-policy
        // restart (the count rose) is known to be a crash.
        const same = prev.containerId === c.containerId;
        const reason = same && c.restartCount > prev.restartCount ? 'crashed' : 'stopped';
        const at = same && finishedAt && ms(finishedAt) !== ms(prev.finishedAt) ? finishedAt : (startedAt ?? now);
        openAlert('C1', key, `${label} is down: ${reason}`, at);
      }
    }
    if (up) resolve('C1', key, startedAt ?? now);

    // C3: health check unhealthy, until it reports healthy, or the service
    // runs a container with no health check (a deploy removed it).
    if (c.health === 'unhealthy' && up) openAlert('C3', key, `${label} is unhealthy`, now);
    if (c.health === 'healthy' || (up && c.health === null)) resolve('C3', key, now);

    // C4: paused, until unpaused.
    if (c.status === 'paused') openAlert('C4', key, `${label} is paused`, now);
    else resolve('C4', key, now);

    // C7: once running, a different version from the one it last ran. (A
    // first sighting has no previous version, so sends none.)
    const running = c.status === 'running';
    if (running && version && prev?.runningVersion && version !== prev.runningVersion) {
      actions.push({
        type: 'event',
        code: 'C7',
        key,
        message: `${label}: ${prev.runningVersion} → ${version}`,
        at: startedAt ?? now,
      });
    }

    states.push({
      key,
      name,
      containerId: c.containerId,
      status: c.status,
      health: c.health,
      startedAt,
      finishedAt,
      restartCount: c.restartCount,
      runningVersion: running && version ? version : (prev?.runningVersion ?? null),
      crashTimes,
    });
  }

  // C5: a service with no container left. Its open conditions end with it.
  // Neon still remembers the service, so if it comes back (as when a deploy
  // removes the old container before starting the new one) it is not new, and
  // C7 compares with the version it last ran.
  for (const [key, prev] of previous) {
    if (groups.has(key)) continue;
    if (prev.containerId === null) {
      states.push(prev);
      continue;
    }
    actions.push({ type: 'event', code: 'C5', key, message: `${prev.name} on ${serverName} was removed`, at: now });
    for (const code of ['C1', 'C2', 'C3', 'C4'] as const) resolve(code, key, now);
    states.push({ ...prev, containerId: null, crashTimes: [] });
  }

  return { actions, states };
}

/**
 * C2 resolves once the service has stayed up for the crash-loop window: since
 * it last started and since its last crash. Run by the scheduled check, since
 * a quiet service sends no reports. Returns the services to resolve and when.
 */
export function crashLoopsEnded(
  states: ServiceSnapshot[],
  openC2: Set<string>,
  rules: AlertRules,
  now: Date,
): { key: string; at: Date }[] {
  const windowMs = rules.crashLoopWindowMinutes * 60_000;
  return states.flatMap((s) => {
    if (!openC2.has(s.key) || s.status !== 'running' || !s.startedAt) return [];
    const stableSince = Math.max(s.startedAt.getTime(), ...s.crashTimes.map((t) => t.getTime()));
    const at = stableSince + windowMs;
    return at <= now.getTime() ? [{ key: s.key, at: new Date(at) }] : [];
  });
}
