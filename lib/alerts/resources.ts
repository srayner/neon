import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getAlertRules } from '@/lib/data/alert-rules';
import { openAlert, resolveAlert, type AlertSubject } from './engine';
import { RESOURCE_CODES, resourceChanges, thresholdOf, type ResourceCode, type Thresholds } from './resource-rules';

// Runs the resource alerts (docs/alerts.md section 6, R1 to R3) against the
// database. The metrics route calls recordResourceReadings after storing a
// report; saveThresholds is the server details page's save.

type Tx = Prisma.TransactionClient;

const serverSubject = (serverId: number): AlertSubject => ({ serverId, key: '', entityType: 'server' });

/** Locks the server's row until the transaction ends, so reports and threshold saves for it take turns. */
async function lockServer(tx: Tx, serverId: number) {
  const rows = await tx.$queryRaw<
    {
      name: string;
      disk_threshold_percent: number | null;
      memory_threshold_percent: number | null;
      cpu_threshold_percent: number | null;
    }[]
  >`SELECT "name", "disk_threshold_percent", "memory_threshold_percent", "cpu_threshold_percent" FROM "server" WHERE "id" = ${serverId} FOR UPDATE`;
  const row = rows[0];
  if (!row) return null;
  const thresholds: Thresholds = {
    disk: row.disk_threshold_percent,
    memory: row.memory_threshold_percent,
    cpu: row.cpu_threshold_percent,
  };
  return { name: row.name, thresholds };
}

async function openResourceCodes(tx: Tx, serverId: number): Promise<Set<ResourceCode>> {
  const open = await tx.alert.findMany({
    where: { serverId, subjectKey: '', status: 'open', code: { in: [...RESOURCE_CODES] } },
    select: { code: true },
  });
  return new Set(open.map((a) => a.code as ResourceCode));
}

const metricFields = { timestamp: true, diskPercent: true, memoryPercent: true, cpuPercent: true } as const;

const toReading = (m: { timestamp: Date; diskPercent: Prisma.Decimal; memoryPercent: Prisma.Decimal; cpuPercent: Prisma.Decimal }) => ({
  at: m.timestamp,
  disk: Number(m.diskPercent),
  memory: Number(m.memoryPercent),
  cpu: Number(m.cpuPercent),
});

/**
 * Judges a report's readings, already stored, and opens or resolves R1 to R3.
 * `from` is the time of the report's earliest reading. One transaction,
 * holding the server's row.
 */
export async function recordResourceReadings(serverId: number, from: Date): Promise<void> {
  const rules = await getAlertRules();
  const lookFrom = new Date(from.getTime() - rules.highUsageMinutes * 60_000);

  await prisma.$transaction(async (tx) => {
    const server = await lockServer(tx, serverId);
    if (!server) return;

    const [open, anchor, recent] = await Promise.all([
      openResourceCodes(tx, serverId),
      tx.serverMetric.findFirst({
        where: { serverId, timestamp: { lte: lookFrom } },
        orderBy: { timestamp: 'desc' },
        select: metricFields,
      }),
      tx.serverMetric.findMany({
        where: { serverId, timestamp: { gt: lookFrom } },
        orderBy: { timestamp: 'asc' },
        select: metricFields,
      }),
    ]);
    const readings = [...(anchor ? [anchor] : []), ...recent].map(toReading);

    const changes = resourceChanges({
      serverName: server.name,
      readings,
      from,
      thresholds: server.thresholds,
      highUsageMinutes: rules.highUsageMinutes,
      open,
    });

    const subject = serverSubject(serverId);
    for (const change of changes) {
      if (change.action === 'open') {
        await openAlert({ code: change.code, subject, message: change.message, at: change.at }, tx);
      } else {
        await resolveAlert({ code: change.code, subject, at: change.at }, tx);
      }
    }
  });
}

/**
 * Saves a server's thresholds (already validated) and resolves the R alerts
 * of any it turns off. A changed threshold changes no alert here: the next
 * reading is judged against it. Returns false if there is no such server.
 */
export async function saveThresholds(serverId: number, thresholds: Thresholds, now = new Date()): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const server = await lockServer(tx, serverId);
    if (!server) return false;

    await tx.server.update({
      where: { id: serverId },
      data: {
        diskThresholdPercent: thresholds.disk,
        memoryThresholdPercent: thresholds.memory,
        cpuThresholdPercent: thresholds.cpu,
      },
    });
    for (const code of RESOURCE_CODES) {
      if (thresholdOf(code, thresholds) == null) {
        await resolveAlert({ code, subject: serverSubject(serverId), at: now }, tx);
      }
    }
    return true;
  });
}
