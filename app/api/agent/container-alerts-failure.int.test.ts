import { randomUUID } from 'crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ContainerInfo } from '@neon/shared';
import { prisma } from '@/lib/prisma';
import { signAgentToken } from '@/lib/auth/jwt';
import { POST as containersReport } from './containers/route';

// Criterion 19: a failure in the container alerts doesn't lose the report.
// A file of its own, as it replaces the alert step for every test in it.

vi.mock('@/lib/alerts/containers', () => ({
  processContainerReport: vi.fn().mockRejectedValue(new Error('alerts are down')),
}));

process.env.JWT_SECRET = `vitest-${randomUUID()}`;
const serverName = `vitest-container-alerts-failure-${randomUUID()}`;

afterAll(async () => {
  await prisma.server.deleteMany({ where: { name: serverName } });
  await prisma.$disconnect();
});

describe('when the alert step fails', () => {
  it('the report is still saved and the error is logged', async () => {
    const server = await prisma.server.create({ data: { name: serverName } });
    const token = await signAgentToken({ serverId: server.id, serverName });
    const container: ContainerInfo = {
      containerId: 'aaaaaaaaaaaa',
      name: 'web-1',
      image: 'atlas:0.17.6',
      imageId: null,
      imageTags: ['atlas:0.17.6'],
      status: 'running',
      health: null,
      ports: '-',
      labels: {},
      networks: [],
      startedAt: null,
      finishedAt: null,
      exitCode: 0,
      oomKilled: false,
      restartCount: 0,
      stopRequest: null,
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await containersReport(
      new NextRequest('http://localhost:3005/api/agent/containers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ containers: [container] }),
      }),
    );

    expect(res.status).toBe(200);
    expect(await prisma.container.count({ where: { serverId: server.id } })).toBe(1);
    expect(logged).toHaveBeenCalledWith('[Agent Containers] Container alerts failed:', expect.objectContaining({ message: 'alerts are down' }));
    logged.mockRestore();
  });
});
