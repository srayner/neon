import { connection } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getAlertRules } from '@/lib/data/alert-rules';
import { neonStartedAt, serverStatus } from '@/lib/alerts/offline';

/**
 * Online or Offline for each server, by the same rule that opens H1
 * (lib/alerts/offline.ts). Reads the alert rules and the open H1s once per call.
 */
async function statusOf() {
  const [{ missedHeartbeats }, openH1] = await Promise.all([
    getAlertRules(),
    prisma.alert.findMany({ where: { code: 'H1', status: 'open' }, select: { serverId: true } }),
  ]);
  const offline = new Set(openH1.map((a) => a.serverId));
  const startedAt = neonStartedAt();
  const now = new Date();
  return (server: { id: number; lastHeartbeatAt: Date | null; createdAt: Date; heartbeatIntervalSeconds: number | null }) =>
    serverStatus({ ...server, h1Open: offline.has(server.id), missedHeartbeats, neonStartedAt: startedAt, now });
}

export async function listServers() {
  await connection();
  const status = await statusOf();
  const servers = await prisma.server.findMany({
    include: {
      _count: {
        select: {
          containers: true,
        },
      },
    },
    orderBy: {
      name: 'asc',
    },
  });

  return servers.map((server) => ({
    id: server.id,
    name: server.name,
    hostname: server.hostname,
    ipAddress: server.ipAddress,
    status: status(server),
    containerCount: server._count.containers,
    cpu: server.currentCpuPercent ? Number(server.currentCpuPercent) : undefined,
    memory: server.currentMemoryPercent ? Number(server.currentMemoryPercent) : undefined,
    disk: server.currentDiskPercent ? Number(server.currentDiskPercent) : undefined,
    cpuCores: server.cpuCores,
    totalMemoryGb: server.totalMemoryGb ? Number(server.totalMemoryGb) : undefined,
    totalDiskGb: server.totalDiskGb ? Number(server.totalDiskGb) : undefined,
    lastMetricsAt: server.lastMetricsAt,
  }));
}

export type ServerSummary = Awaited<ReturnType<typeof listServers>>[number];

/** Returns null when no server has this id. */
export async function getServerDetail(serverId: number) {
  await connection();
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: {
      containers: {
        orderBy: { name: 'asc' },
      },
      services: {
        include: {
          containers: true,
          dependsOn: {
            include: {
              dependsOn: {
                select: {
                  id: true,
                  name: true,
                  composeService: true,
                  status: true,
                },
              },
            },
          },
          dependedOnBy: {
            include: {
              service: {
                select: {
                  id: true,
                  name: true,
                  composeService: true,
                  status: true,
                },
              },
            },
          },
        },
        orderBy: { name: 'asc' },
      },
    },
  });

  if (!server) {
    return null;
  }
  const status = await statusOf();

  return {
    id: server.id,
    name: server.name,
    hostname: server.hostname,
    ipAddress: server.ipAddress,
    status: status(server),
    cpuCores: server.cpuCores,
    totalMemoryGb: server.totalMemoryGb ? Number(server.totalMemoryGb) : undefined,
    totalDiskGb: server.totalDiskGb ? Number(server.totalDiskGb) : undefined,
    cpu: server.currentCpuPercent ? Number(server.currentCpuPercent) : undefined,
    memory: server.currentMemoryPercent ? Number(server.currentMemoryPercent) : undefined,
    disk: server.currentDiskPercent ? Number(server.currentDiskPercent) : undefined,
    lastMetricsAt: server.lastMetricsAt,
    thresholds: {
      disk: server.diskThresholdPercent,
      memory: server.memoryThresholdPercent,
      cpu: server.cpuThresholdPercent,
    },
    createdAt: server.createdAt,
    osName: server.osName,
    osVersion: server.osVersion,
    osKernel: server.osKernel,
    osArch: server.osArch,
    dockerVersion: server.dockerVersion,
    containers: server.containers.map((c) => ({
      id: c.id,
      containerId: c.containerId,
      name: c.name,
      image: c.image,
      status: c.status,
      health: c.health,
      ports: c.ports,
    })),
    services: server.services.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      serviceType: s.serviceType,
      composeProject: s.composeProject,
      composeService: s.composeService,
      version: s.version,
      status: s.status,
      containers: s.containers.map((c) => ({
        id: c.id,
        containerId: c.containerId,
        name: c.name,
        status: c.status,
        health: c.health,
      })),
      dependsOn: s.dependsOn.map((d) => ({
        id: d.dependsOn.id,
        name: d.dependsOn.name,
        composeService: d.dependsOn.composeService,
        status: d.dependsOn.status,
        dependencyType: d.dependencyType,
        inferred: d.inferred,
      })),
      dependedOnBy: s.dependedOnBy.map((d) => ({
        id: d.service.id,
        name: d.service.name,
        composeService: d.service.composeService,
        status: d.service.status,
      })),
    })),
  };
}

export type ServerDetail = NonNullable<Awaited<ReturnType<typeof getServerDetail>>>;
