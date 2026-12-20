import type { ContainerInfo } from '@neon/shared';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getAlertRules } from '@/lib/data/alert-rules';
import { serviceSubjectKey } from '@/lib/agent/services';
import { openAlert, recordEvent, resolveAlert, type AlertSubject } from './engine';
import { newServerMessage } from './host-rules';
import {
  crashLoopsEnded,
  evaluateContainerReport,
  type ContainerConditionCode,
  type ServiceSnapshot,
} from './container-rules';

// Runs the container alert rules (container-rules.ts) against the database:
// loads what Neon knew, applies the alert changes through the engine, and
// saves what Neon now knows.

const CONDITION_CODES: ContainerConditionCode[] = ['C1', 'C2', 'C3', 'C4'];

type Tx = Prisma.TransactionClient;

/** The first key of the server locks below; the second is the server's id. */
export const CONTAINER_ALERTS_LOCK = 6; // docs/alerts.md section 6

/**
 * Runs `work` in one transaction holding a database lock on the server's
 * container alerts. Work on one server therefore runs one at a time, wherever
 * it comes from (two reports arriving together, or a report and the scheduled
 * check), so it never compares against state another run is changing. Its
 * alerts and the state it saves are kept together or not at all, so a
 * failure is retried in full by the next report, without repeating events.
 */
function withServerLock<T>(serverId: number, work: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CONTAINER_ALERTS_LOCK}::int, ${serverId}::int)`;
    return work(tx);
  });
}

/** Processes a server's container report, after any work still in progress for that server. */
export async function processContainerReport(
  serverId: number,
  serverName: string,
  containers: ContainerInfo[],
  now = new Date(),
): Promise<void> {
  const rules = await getAlertRules();
  await withServerLock(serverId, (tx) => applyContainerReport(tx, serverId, serverName, containers, rules, now));
}

function toSnapshot(row: {
  subjectKey: string;
  name: string;
  containerId: string | null;
  status: ServiceSnapshot['status'];
  health: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  restartCount: number;
  runningVersion: string | null;
  crashTimes: Date[];
}): ServiceSnapshot {
  return {
    key: row.subjectKey,
    name: row.name,
    containerId: row.containerId,
    status: row.status,
    health: row.health,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    restartCount: row.restartCount,
    runningVersion: row.runningVersion,
    crashTimes: row.crashTimes,
  };
}

async function applyContainerReport(
  tx: Tx,
  serverId: number,
  serverName: string,
  containers: ContainerInfo[],
  rules: Awaited<ReturnType<typeof getAlertRules>>,
  now: Date,
) {
  const server = await tx.server.findUniqueOrThrow({ where: { id: serverId }, select: { containersSeenAt: true } });
  const rows = await tx.serviceState.findMany({ where: { serverId } });
  const openRows = await tx.alert.findMany({
    where: { serverId, status: 'open', code: { in: CONDITION_CODES } },
    select: { code: true, subjectKey: true },
  });

  const { actions, states } = evaluateContainerReport({
    serverName,
    previous: rows.map(toSnapshot),
    containers,
    open: openRows.map((r) => ({ code: r.code as ContainerConditionCode, key: r.subjectKey })),
    rules,
    now,
    firstSighting: server.containersSeenAt === null,
  });

  // Link activity entries to the service Neon shows, where it still exists.
  const stored = await tx.container.findMany({
    where: { serverId, containerId: { in: containers.map((c) => c.containerId) } },
    select: { containerId: true, serviceId: true },
  });
  const serviceIdByContainer = new Map(stored.map((c) => [c.containerId, c.serviceId]));
  const serviceIds = new Map<string, number>();
  for (const c of containers) {
    const id = serviceIdByContainer.get(c.containerId);
    if (id != null) serviceIds.set(serviceSubjectKey(c), id);
  }
  const subject = (key: string): AlertSubject => ({
    serverId,
    key,
    entityType: 'service',
    serviceId: serviceIds.get(key),
  });

  for (const action of actions) {
    if (action.type === 'open') {
      await openAlert({ code: action.code, subject: subject(action.key), message: action.message, at: action.at }, tx);
    } else if (action.type === 'resolve') {
      await resolveAlert({ code: action.code, subject: subject(action.key), at: action.at }, tx);
    } else {
      await recordEvent({ code: action.code, subject: subject(action.key), message: action.message, at: action.at }, tx);
    }
  }

  for (const { key, ...state } of states) {
    await tx.serviceState.upsert({
      where: { serverId_subjectKey: { serverId, subjectKey: key } },
      create: { serverId, subjectKey: key, ...state },
      update: state,
    });
  }
  if (server.containersSeenAt === null) {
    // First sighting (docs/alerts.md section 6 notes): H6 instead of C6 and C7.
    await recordEvent(
      {
        code: 'H6',
        subject: { serverId, key: '', entityType: 'server' },
        message: newServerMessage(serverName, containers.length),
        at: now,
      },
      tx,
    );
    await tx.server.update({ where: { id: serverId }, data: { containersSeenAt: now } });
  }
}

/**
 * Resolves C2 for every service that has stayed up for the crash-loop window
 * (docs/alerts.md section 6 notes). Run by the scheduled check.
 */
export async function resolveEndedCrashLoops(now = new Date()): Promise<void> {
  const openC2 = await prisma.alert.findMany({
    where: { code: 'C2', status: 'open' },
    select: { serverId: true, subjectKey: true },
  });
  if (openC2.length === 0) return;

  const rules = await getAlertRules();
  const byServer = new Map<number, Set<string>>();
  for (const a of openC2) byServer.set(a.serverId, (byServer.get(a.serverId) ?? new Set()).add(a.subjectKey));

  for (const [serverId, keys] of byServer) {
    await withServerLock(serverId, async (tx) => {
      const rows = await tx.serviceState.findMany({ where: { serverId, subjectKey: { in: [...keys] } } });
      for (const { key, at } of crashLoopsEnded(rows.map(toSnapshot), keys, rules, now)) {
        await resolveAlert({ code: 'C2', subject: { serverId, key, entityType: 'service' }, at }, tx);
      }
    });
  }
}
