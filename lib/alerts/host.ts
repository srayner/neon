import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getAlertRules } from '@/lib/data/alert-rules';
import { recordDockerReachable } from '@/lib/agent/facts';
import { openAlert, recordEvent, resolveAlert, type AlertSubject } from './engine';
import { neonStartedAt, offlineSince } from './offline';
import {
  dockerUnreachableMessage,
  gapSubjectKey,
  monitoringGapMessage,
  offlineMessage,
  versionChanges,
  type HostDetails,
} from './host-rules';

// Runs the host alerts (docs/alerts.md section 6, H1 to H5) against the
// database. H6 is sent with a server's first container report (containers.ts).

type Tx = Prisma.TransactionClient;

const serverSubject = (serverId: number, key = ''): AlertSubject => ({ serverId, key, entityType: 'server' });

/** Locks the server's row until the transaction ends, and reads its heartbeat facts. */
async function lockServer(tx: Tx, serverId: number) {
  const rows = await tx.$queryRaw<
    { name: string; last_heartbeat_at: Date | null; created_at: Date; heartbeat_interval_seconds: number | null }[]
  >`SELECT "name", "last_heartbeat_at", "created_at", "heartbeat_interval_seconds" FROM "server" WHERE "id" = ${serverId} FOR UPDATE`;
  return rows[0] ?? null;
}

/**
 * A heartbeat: records when it arrived, resolves H1, and opens or resolves H2
 * from whether the agent can reach Docker (left alone when an older agent
 * doesn't say). One transaction, holding the server's row, so the offline
 * check can't open H1 from a heartbeat time this is replacing.
 */
export async function recordHeartbeat(
  serverId: number,
  serverName: string,
  dockerReachable: boolean | undefined,
  now = new Date(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.server.update({ where: { id: serverId }, data: { lastHeartbeatAt: now } });
    await resolveAlert({ code: 'H1', subject: serverSubject(serverId), at: now }, tx);

    if (typeof dockerReachable !== 'boolean') return;
    const changedAt = (await recordDockerReachable(serverId, dockerReachable, now, tx)) ?? now;
    if (dockerReachable) {
      await resolveAlert({ code: 'H2', subject: serverSubject(serverId), at: changedAt }, tx);
    } else {
      await openAlert(
        { code: 'H2', subject: serverSubject(serverId), message: dockerUnreachableMessage(serverName), at: changedAt },
        tx,
      );
    }
  });
}

/**
 * Opens H1 for every server that is offline by the shared rule (offline.ts).
 * Run by the scheduled check. Each server is read again under its row lock
 * before H1 opens, so a heartbeat arriving meanwhile is seen.
 */
export async function openOfflineAlerts(now = new Date()): Promise<void> {
  const rules = await getAlertRules();
  const startedAt = neonStartedAt();
  const isOffline = (s: { lastHeartbeatAt: Date | null; createdAt: Date; heartbeatIntervalSeconds: number | null }) =>
    offlineSince({ ...s, missedHeartbeats: rules.missedHeartbeats, neonStartedAt: startedAt, now });

  const [servers, open] = await Promise.all([
    prisma.server.findMany({ select: { id: true, lastHeartbeatAt: true, createdAt: true, heartbeatIntervalSeconds: true } }),
    prisma.alert.findMany({ where: { code: 'H1', status: 'open' }, select: { serverId: true } }),
  ]);
  const alreadyOpen = new Set(open.map((a) => a.serverId));

  for (const server of servers) {
    if (alreadyOpen.has(server.id) || !isOffline(server)) continue;
    await prisma.$transaction(async (tx) => {
      const locked = await lockServer(tx, server.id);
      if (!locked) return; // deleted meanwhile
      const since = isOffline({
        lastHeartbeatAt: locked.last_heartbeat_at,
        createdAt: locked.created_at,
        heartbeatIntervalSeconds: locked.heartbeat_interval_seconds,
      });
      if (!since) return;
      await openAlert(
        { code: 'H1', subject: serverSubject(server.id), message: offlineMessage(locked.name), at: since },
        tx,
      );
    });
  }
}

/** A gap's times, or null when they are missing, not dates, or out of order. */
function parseGap(gap: unknown): { from: Date; to: Date } | null {
  const { from, to } = (gap ?? {}) as { from?: unknown; to?: unknown };
  if (typeof from !== 'string' || typeof to !== 'string') return null;
  const fromDate = new Date(from);
  const toDate = new Date(to);
  if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime()) || toDate < fromDate) return null;
  return { from: fromDate, to: toDate };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * Sends H3 for each gap in the agent's view of Docker. The agent resends a
 * gap until Neon accepts it, so:
 * - a gap already recorded is skipped (a unique index on the H3 subject key,
 *   which names the gap);
 * - an invalid gap is skipped, not rejected. Rejecting it would leave it at
 *   the head of the agent's queue for ever, holding back every later gap. A
 *   clock stepped back during the gap can make it end before it starts.
 */
export async function recordDockerGaps(
  serverId: number,
  serverName: string,
  gaps: unknown[],
): Promise<{ created: number; invalid: number }> {
  const parsed = gaps.map(parseGap).filter((g) => g !== null);
  let created = 0;
  for (const { from, to } of parsed) {
    try {
      await recordEvent({
        code: 'H3',
        subject: serverSubject(serverId, gapSubjectKey(from, to)),
        message: monitoringGapMessage(serverName, from, to),
        at: to,
      });
      created++;
    } catch (error) {
      if (isUniqueViolation(error)) continue;
      throw error;
    }
  }
  return { created, invalid: gaps.length - parsed.length };
}

/**
 * Saves a registration and sends H4 and H5 when the host's OS, kernel or
 * Docker version differs from the stored one. Host details are saved only
 * when the registration has them (hostDetails): otherwise the stored ones are
 * kept, so the next registration still has something to compare with. The
 * stored row is read under its lock, so two registrations at once compare
 * against each other's result, not the same old value.
 */
export async function registerServer(
  serverName: string,
  data: Omit<Prisma.ServerCreateInput, 'name' | keyof HostDetails>,
  host: HostDetails | null,
  now = new Date(),
) {
  return prisma.$transaction(async (tx) => {
    const [before] = await tx.$queryRaw<
      { os_name: string | null; os_kernel: string | null; docker_version: string | null }[]
    >`SELECT "os_name", "os_kernel", "docker_version" FROM "server" WHERE "name" = ${serverName} FOR UPDATE`;

    // A value the agent couldn't read leaves the stored one alone.
    const hostData = host
      ? Object.fromEntries(Object.entries(host).filter(([, value]) => value !== null))
      : {};
    const server = await tx.server.upsert({
      where: { name: serverName },
      update: { ...data, ...hostData },
      create: { name: serverName, ...data, ...hostData },
    });

    if (before && host) {
      const events = versionChanges(
        serverName,
        { osName: before.os_name, osKernel: before.os_kernel, dockerVersion: before.docker_version },
        host,
      );
      for (const { code, message } of events) {
        await recordEvent({ code, subject: serverSubject(server.id), message, at: now }, tx);
      }
    }
    return server;
  });
}
