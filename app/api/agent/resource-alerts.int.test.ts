import { randomUUID } from 'crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { signAgentToken } from '@/lib/auth/jwt';
import { getAlertRules } from '@/lib/data/alert-rules';
import { getServerDetail } from '@/lib/data/servers';
import { POST as register } from './register/route';
import { POST as metricsReport } from './metrics/route';
import { PUT as putThresholds } from '../servers/[id]/thresholds/route';

// docs/alerts.md section 6 (R1 to R3) and 7.2, through the agent's metrics
// endpoint, the thresholds endpoint and the database. The rules themselves
// are tested in lib/alerts/resource-rules.test.ts. Each test uses its own
// server, deleted afterwards with everything that belongs to it.

// The page loader waits for a request (connection()); there is none in a test.
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  connection: async () => {},
}));

process.env.JWT_SECRET = `vitest-${randomUUID()}`;
process.env.AGENT_SECRET = `vitest-${randomUUID()}`;

const serverNames: string[] = [];

afterAll(async () => {
  await prisma.server.deleteMany({ where: { name: { in: serverNames } } });
  await prisma.$disconnect();
});

const serverInfo = {
  hostname: 'vitest-host',
  cpuCores: 4,
  totalMemoryGb: 8,
  totalDiskGb: 100,
  osName: 'Ubuntu 24.04.1 LTS',
  osVersion: '3.20.3',
  osKernel: '6.8.0-49-generic',
  osArch: 'x86_64',
  dockerVersion: '29.6.2',
  heartbeatIntervalSeconds: 60,
};

function request(url: string, method: string, body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

interface Usage {
  at: Date;
  disk?: number;
  memory?: number;
  cpu?: number;
}

/** Registers a new server through the endpoint, as an agent does on start. */
async function newServer() {
  const name = `vitest-resource-alerts-${randomUUID()}`;
  serverNames.push(name);
  const res = await register(
    request('http://localhost:3005/api/agent/register', 'POST', { serverName: name, serverInfo, agentVersion: 'test' }, {
      'X-Agent-Secret': process.env.AGENT_SECRET!,
    }),
  );
  expect(res.status).toBe(200);
  const server = await prisma.server.findUniqueOrThrow({ where: { name } });
  const auth = { Authorization: `Bearer ${await signAgentToken({ serverId: server.id, serverName: name })}` };

  return {
    id: server.id,
    name,
    /** One metrics report, as the agent sends it: unset metrics are low. */
    async report(readings: Usage[]) {
      const metrics = readings.map(({ at, disk = 10, memory = 10, cpu = 10 }) => ({
        timestamp: at.toISOString(),
        cpuPercent: cpu,
        memoryPercent: memory,
        diskPercent: disk,
        memoryUsedGb: 1,
        memoryTotalGb: 8,
        diskUsedGb: 10,
        diskTotalGb: 100,
        networkRxBytes: 0,
        networkTxBytes: 0,
      }));
      const res = await metricsReport(request('http://localhost:3005/api/agent/metrics', 'POST', { metrics }, auth));
      expect(res.status).toBe(200);
    },
    putThresholds: (body: unknown) =>
      putThresholds(request(`http://localhost:3005/api/servers/${server.id}/thresholds`, 'PUT', body), {
        params: Promise.resolve({ id: String(server.id) }),
      }),
    thresholds: async () => (await getServerDetail(server.id))!.thresholds,
    alerts: (code: string) =>
      prisma.alert.findMany({
        where: { serverId: server.id, code },
        include: { notifications: { orderBy: { id: 'asc' } } },
        orderBy: { id: 'asc' },
      }),
  };
}

describe('R1 Disk nearly full, through the metrics endpoint', () => {
  it('opens at the time of the reading above the threshold and resolves at the reading back below', async () => {
    const s = await newServer();
    const highAt = minutesAgo(3);
    const lowAt = minutesAgo(1);

    await s.report([{ at: minutesAgo(4), disk: 80 }, { at: highAt, disk: 92 }]);
    const opened = await s.alerts('R1');
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ status: 'open', severity: 'warning', message: `${s.name} disk 92% (threshold 90%)` });
    expect(opened[0].openedAt).toEqual(highAt);

    await s.report([{ at: minutesAgo(2), disk: 95 }]);
    expect(await s.alerts('R1')).toHaveLength(1);

    await s.report([{ at: lowAt, disk: 90 }]);
    const [r1] = await s.alerts('R1');
    expect(r1).toMatchObject({ status: 'resolved', resolvedAt: lowAt });
    expect(r1.notifications.map((n) => n.kind)).toEqual(['opened', 'resolved']);
  });
});

describe('R3 CPU high, looking back on readings from earlier reports', () => {
  it('opens on a report whose own reading completes the set time with readings already stored', async () => {
    const s = await newServer();
    const { highUsageMinutes: n } = await getAlertRules();

    // One report a minute apart, n readings: not yet a full set time.
    await s.report(Array.from({ length: n }, (_, i) => ({ at: minutesAgo(n + 1 - i), cpu: 97 })));
    expect(await s.alerts('R3')).toEqual([]);

    const at = minutesAgo(1);
    await s.report([{ at, cpu: 97 }]);
    const [r3] = await s.alerts('R3');
    expect(r3).toMatchObject({ status: 'open', message: `${s.name} cpu 97% (threshold 90%)` });
    expect(r3.openedAt).toEqual(at);
    expect(await s.alerts('R2')).toEqual([]);
  });
});

describe('Thresholds, through the thresholds endpoint', () => {
  it('a newly registered server has 90% for each, as the page shows', async () => {
    const s = await newServer();
    expect(await s.thresholds()).toEqual({ disk: 90, memory: 90, cpu: 90 });
  });

  it('saves whole numbers from 1 to 99, and blanks', async () => {
    const s = await newServer();
    const res = await s.putThresholds({ disk: 1, memory: 99, cpu: null });
    expect(res.status).toBe(200);
    expect(await s.thresholds()).toEqual({ disk: 1, memory: 99, cpu: null });
  });

  it('rejects an invalid value with a message for that field, and saves nothing', async () => {
    const s = await newServer();
    await s.putThresholds({ disk: 80, memory: 85, cpu: 70 });

    const res = await s.putThresholds({ disk: 100, memory: 50, cpu: 'lots' });
    expect(res.status).toBe(400);
    const { errors } = await res.json();
    expect(Object.keys(errors).sort()).toEqual(['cpu', 'disk']);
    expect(await s.thresholds()).toEqual({ disk: 80, memory: 85, cpu: 70 });
  });

  it('answers 404 for a server that does not exist', async () => {
    const res = await putThresholds(request('http://localhost:3005/api/servers/2147483000/thresholds', 'PUT', { disk: 90, memory: 90, cpu: 90 }), {
      params: Promise.resolve({ id: '2147483000' }),
    });
    expect(res.status).toBe(404);
  });

  it('clearing a threshold resolves its open alert, with a resolved notification, and leaves the others alone', async () => {
    const s = await newServer();
    await s.putThresholds({ disk: 90, memory: 90, cpu: 10 });
    // Disk 95% opens R1; CPU 50% against a 10% threshold, held for the set
    // time, opens R3.
    const { highUsageMinutes: n } = await getAlertRules();
    await s.report(Array.from({ length: n + 1 }, (_, i) => ({ at: minutesAgo(n + 1 - i), disk: 95, cpu: 50 })));
    expect((await s.alerts('R1'))[0].status).toBe('open');
    expect((await s.alerts('R3'))[0].status).toBe('open');

    await s.putThresholds({ disk: null, memory: 90, cpu: 10 });

    const [r1] = await s.alerts('R1');
    expect(r1.status).toBe('resolved');
    expect(r1.notifications.map((n) => n.kind)).toEqual(['opened', 'resolved']);
    expect((await s.alerts('R3'))[0].status).toBe('open');

    // Turned off: a disk reading far above opens nothing.
    await s.report([{ at: new Date(), disk: 99, cpu: 50 }]);
    expect(await s.alerts('R1')).toHaveLength(1);
  });

  it('changing a threshold (not clearing it) changes no alert until the next reading', async () => {
    const s = await newServer();
    await s.report([{ at: minutesAgo(2), disk: 95 }]);

    await s.putThresholds({ disk: 99, memory: 90, cpu: 90 });
    expect((await s.alerts('R1'))[0].status).toBe('open');

    await s.report([{ at: minutesAgo(1), disk: 95 }]);
    expect((await s.alerts('R1'))[0].status).toBe('resolved');
  });
});
