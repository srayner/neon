import { randomUUID } from 'crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ContainerInfo } from '@neon/shared';
import { prisma } from '@/lib/prisma';
import { processContainerReport } from './containers';

// Finding 3 of the review: a report's alerts and the state it saves succeed
// or fail together, so when an alert fails partway through, the next report
// retries the whole report without repeating events already recorded.
// A file of its own, as it makes the engine's first C1 open fail.

const failNextC1 = vi.hoisted(() => ({ armed: false }));
vi.mock('./engine', async (importOriginal) => {
  const engine = await importOriginal<typeof import('./engine')>();
  return {
    ...engine,
    openAlert: (...args: Parameters<typeof engine.openAlert>) => {
      if (failNextC1.armed && args[0].code === 'C1') {
        failNextC1.armed = false;
        return Promise.reject(new Error('database hiccup'));
      }
      return engine.openAlert(...args);
    },
  };
});

const project = `vitest${randomUUID().slice(0, 8)}`;
const servers: number[] = [];

afterAll(async () => {
  await prisma.server.deleteMany({ where: { id: { in: servers } } });
  await prisma.$disconnect();
});

function container(service: string, over: Partial<ContainerInfo> = {}): ContainerInfo {
  return {
    containerId: `${service}-container`,
    name: `${project}-${service}-1`,
    image: 'atlas:0.17.6',
    imageId: 'sha256:1',
    imageTags: ['atlas:0.17.6'],
    status: 'running',
    health: null,
    ports: '-',
    labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service },
    networks: [],
    startedAt: '2026-11-27T12:00:00.000Z',
    finishedAt: null,
    exitCode: 0,
    oomKilled: false,
    restartCount: 0,
    stopRequest: null,
    ...over,
  };
}

describe('when an alert fails partway through a report', () => {
  it('nothing from that report is kept, and the next report sends each alert once', async () => {
    const server = await prisma.server.create({ data: { name: `vitest-containers-retry-${randomUUID()}` } });
    servers.push(server.id);
    await processContainerReport(server.id, server.name, [container('web')]);

    // A new service (C6, recorded first) and web stopping (C1, which fails).
    const next = [container('db'), container('web', { status: 'exited', finishedAt: '2026-11-27T12:05:00.000Z', stopRequest: 'stop' })];
    // The first report sent H6; the failed one must add nothing to it.
    const alertsBefore = await prisma.alert.count({ where: { serverId: server.id } });
    failNextC1.armed = true;
    await expect(processContainerReport(server.id, server.name, next)).rejects.toThrow('database hiccup');
    expect(await prisma.alert.count({ where: { serverId: server.id } })).toBe(alertsBefore);
    expect((await prisma.serviceState.findMany({ where: { serverId: server.id } })).map((s) => s.subjectKey)).toEqual([
      `compose:${project}:web`,
    ]);

    await processContainerReport(server.id, server.name, next);
    // Container alerts only: the first report also sent H6.
    const alerts = await prisma.alert.findMany({ where: { serverId: server.id, code: { startsWith: 'C' } }, orderBy: { id: 'asc' } });
    expect(alerts.map((a) => a.code)).toEqual(['C6', 'C1']);
  });
});
