import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ContainerInfo } from '@neon/shared';
import { prisma } from '@/lib/prisma';
import { signAgentToken } from '@/lib/auth/jwt';
import { openOfflineAlerts } from '@/lib/alerts/host';
import { getAlertRules } from '@/lib/data/alert-rules';
import { listServers } from '@/lib/data/servers';
import { POST as register } from './register/route';
import { POST as heartbeat } from './heartbeat/route';
import { POST as containersReport } from './containers/route';

// docs/alerts.md section 6, H1 to H6, through the agent endpoints and the
// database. The rules themselves are tested in lib/alerts/offline.test.ts and
// lib/alerts/host-rules.test.ts; H3 is tested with the other agent facts in
// agent-facts.int.test.ts. Each test uses its own server, deleted afterwards
// with everything that belongs to it.

// The page loaders wait for a request (connection()); there is none in a test.
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  connection: async () => {},
}));

process.env.JWT_SECRET = `vitest-${randomUUID()}`;
process.env.AGENT_SECRET = `vitest-${randomUUID()}`;

const serverNames: string[] = [];

// As the agent sends them: osVersion is its own container's release; the
// host's OS, kernel and Docker version come from Docker.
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

// When the agent can't reach Docker it sends its container's own OS instead.
const withoutDocker = { osName: 'Alpine Linux v3.20', osKernel: '6.8.0-49-generic', osArch: 'x64', dockerVersion: null };

function post(path: string, body: unknown, headers: Record<string, string>) {
  return new NextRequest(`http://localhost:3005/api/agent/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** Registers a new server through the endpoint, as an agent does on start. */
async function newServer(info: Record<string, unknown> = serverInfo) {
  const name = `vitest-host-alerts-${randomUUID()}`;
  serverNames.push(name);
  const agent = {
    name,
    async register(over: Record<string, unknown> = {}) {
      const res = await register(
        post('register', { serverName: name, serverInfo: { ...info, ...over }, agentVersion: 'test' }, {
          'X-Agent-Secret': process.env.AGENT_SECRET!,
        }),
      );
      expect(res.status).toBe(200);
      return prisma.server.findUniqueOrThrow({ where: { name } });
    },
  };
  const server = await agent.register();
  const auth = { Authorization: `Bearer ${await signAgentToken({ serverId: server.id, serverName: name })}` };
  return {
    ...agent,
    id: server.id,
    async heartbeat(body: Record<string, unknown> = {}) {
      const res = await heartbeat(post('heartbeat', { timestamp: new Date().toISOString(), agentVersion: 'test', ...body }, auth));
      expect(res.status).toBe(200);
    },
    async report(containers: ContainerInfo[]) {
      expect((await containersReport(post('containers', { containers }, auth))).status).toBe(200);
    },
    alerts: (code: string) =>
      prisma.alert.findMany({ where: { serverId: server.id, code }, include: { notifications: true }, orderBy: { id: 'asc' } }),
    allAlerts: () => prisma.alert.findMany({ where: { serverId: server.id }, orderBy: { id: 'asc' } }),
  };
}

afterAll(async () => {
  await prisma.server.deleteMany({ where: { name: { in: serverNames } } });
  await prisma.$disconnect();
});

// H1: the check runs over every server, so the tests run it at a time far
// enough ahead for the test server to be offline. Other servers in the dev
// database would then get H1 too: remove every H1 the tests opened.
let lastAlertIdBefore = 0;
beforeAll(async () => {
  lastAlertIdBefore = (await prisma.alert.aggregate({ _max: { id: true } }))._max.id ?? 0;
});
afterEach(async () => {
  await prisma.alert.deleteMany({ where: { code: 'H1', id: { gt: lastAlertIdBefore } } });
});

/** A time when a server whose last heartbeat was now is offline at the current settings. */
async function whenOffline(intervalSeconds = serverInfo.heartbeatIntervalSeconds) {
  const { missedHeartbeats } = await getAlertRules();
  return new Date(Date.now() + (missedHeartbeats * intervalSeconds + 60) * 1000);
}

describe('H1 Server offline', () => {
  it('records when each heartbeat arrives', async () => {
    const s = await newServer();
    const before = Date.now();
    await s.heartbeat();
    const { lastHeartbeatAt } = await prisma.server.findUniqueOrThrow({ where: { id: s.id } });
    expect(lastHeartbeatAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(lastHeartbeatAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('opens once, at the time the server went offline, and resolves on the next heartbeat', async () => {
    const s = await newServer();
    await s.heartbeat();
    const { lastHeartbeatAt } = await prisma.server.findUniqueOrThrow({ where: { id: s.id } });
    const { missedHeartbeats } = await getAlertRules();
    const offlineAt = new Date(lastHeartbeatAt!.getTime() + missedHeartbeats * 60_000);

    await openOfflineAlerts(new Date(offlineAt.getTime() - 1000));
    expect(await s.alerts('H1')).toHaveLength(0);

    const now = await whenOffline();
    await openOfflineAlerts(now);
    await openOfflineAlerts(new Date(now.getTime() + 30_000)); // the next run sends nothing new
    const [opened] = await s.alerts('H1');
    expect(await s.alerts('H1')).toHaveLength(1);
    expect(opened).toMatchObject({
      status: 'open',
      severity: 'critical',
      openedAt: offlineAt,
      message: `${s.name} offline: no heartbeat from its agent`,
    });
    expect(opened.notifications.map((n) => n.kind)).toEqual(['opened']);

    // The page agrees while H1 is open, even though Neon's own start is recent.
    expect((await listServers()).find((server) => server.id === s.id)?.status).toBe('offline');

    await s.heartbeat();
    expect((await listServers()).find((server) => server.id === s.id)?.status).toBe('online');
    const [resolved] = await s.alerts('H1');
    expect(resolved.status).toBe('resolved');
    expect(resolved.notifications.map((n) => n.kind)).toEqual(['opened', 'resolved']);
  });

  // A new server registers before its first heartbeat; Neon may have been up for days.
  it('does not open, and the server shows Online, between registering and the first heartbeat', async () => {
    const uptime = vi.spyOn(process, 'uptime').mockReturnValue(86_400); // Neon has been up a day
    try {
      const s = await newServer();
      const { missedHeartbeats } = await getAlertRules();
      const justBeforeLimit = new Date(Date.now() + (missedHeartbeats * 60 - 5) * 1000);
      await openOfflineAlerts(justBeforeLimit);
      expect(await s.alerts('H1')).toHaveLength(0);
      const listed = (await listServers()).find((server) => server.id === s.id);
      expect(listed?.status).toBe('online');
    } finally {
      uptime.mockRestore();
    }
  });

  it('uses the interval the server reported', async () => {
    const s = await newServer({ ...serverInfo, heartbeatIntervalSeconds: 600 });
    await s.heartbeat();
    await openOfflineAlerts(await whenOffline(60));
    expect(await s.alerts('H1')).toHaveLength(0);
    await openOfflineAlerts(await whenOffline(600));
    expect(await s.alerts('H1')).toHaveLength(1);
  });

  // The design's timing clash: the check read an old heartbeat time just as a
  // new heartbeat was being saved. It must look again under the row lock.
  it('does not open for a heartbeat that arrives while the check is running', async () => {
    const s = await newServer();
    await s.heartbeat();
    const now = await whenOffline();

    let locked!: () => void;
    let release!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const released = new Promise<void>((r) => (release = r));
    // A heartbeat at `now`, saved but not yet committed when the check runs.
    const slowHeartbeat = prisma.$transaction(async (tx) => {
      await tx.server.update({ where: { id: s.id }, data: { lastHeartbeatAt: now } });
      locked();
      await released;
    });
    await isLocked;

    const check = openOfflineAlerts(now);
    await new Promise((r) => setTimeout(r, 300)); // the check has read the old time and is waiting
    release();
    await Promise.all([slowHeartbeat, check]);

    expect(await s.alerts('H1')).toHaveLength(0);
  });
});

describe('H2 Docker unreachable', () => {
  it('opens when a heartbeat says the agent cannot reach Docker, at the time that changed', async () => {
    const s = await newServer();
    await s.heartbeat({ dockerReachable: true });
    await s.heartbeat({ dockerReachable: false });
    await s.heartbeat({ dockerReachable: false }); // still unreachable: nothing new
    const { dockerReachableChangedAt } = await prisma.server.findUniqueOrThrow({ where: { id: s.id } });

    const alerts = await s.alerts('H2');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      status: 'open',
      severity: 'critical',
      openedAt: dockerReachableChangedAt,
      message: `${s.name}: the agent can't reach Docker`,
    });
  });

  it('resolves when a heartbeat says the agent can reach Docker again', async () => {
    const s = await newServer();
    await s.heartbeat({ dockerReachable: false });
    await s.heartbeat({ dockerReachable: true });
    const { dockerReachableChangedAt } = await prisma.server.findUniqueOrThrow({ where: { id: s.id } });

    const [alert] = await s.alerts('H2');
    expect(alert).toMatchObject({ status: 'resolved', resolvedAt: dockerReachableChangedAt });
    expect(alert.notifications.map((n) => n.kind)).toEqual(['opened', 'resolved']);
  });

  it('is left alone by an agent too old to report Docker reachability', async () => {
    const s = await newServer();
    await s.heartbeat({ dockerReachable: false });
    await s.heartbeat({});
    expect((await s.alerts('H2')).map((a) => a.status)).toEqual(['open']);
  });
});

describe('H4 OS version changed and H5 Docker version changed', () => {
  it('sends nothing when a server registers with the same versions (agent restart, token renewal)', async () => {
    const s = await newServer();
    await s.register();
    await s.register();
    expect(await s.allAlerts()).toEqual([]);
  });

  it('sends nothing for a new server', async () => {
    const s = await newServer();
    expect(await s.allAlerts()).toEqual([]);
  });

  it('sends H4 with the old and new values when the host OS or kernel changes, and saves the new ones', async () => {
    const s = await newServer();
    const saved = await s.register({ osName: 'Ubuntu 24.04.2 LTS', osKernel: '6.8.0-51-generic' });
    expect(saved).toMatchObject({ osName: 'Ubuntu 24.04.2 LTS', osKernel: '6.8.0-51-generic' });
    await s.register({ osName: 'Ubuntu 24.04.2 LTS', osKernel: '6.8.0-51-generic' }); // the same again: nothing new

    const alerts = await s.alerts('H4');
    expect(alerts.map((a) => [a.severity, a.status, a.message])).toEqual([
      ['info', 'resolved', `${s.name}: OS Ubuntu 24.04.1 LTS → Ubuntu 24.04.2 LTS, kernel 6.8.0-49-generic → 6.8.0-51-generic`],
    ]);
    expect(alerts[0].notifications).toHaveLength(1);
  });

  it("sends nothing when only the agent's own container release changes (a new agent image)", async () => {
    const s = await newServer();
    await s.register({ osVersion: '3.21.0' });
    expect(await s.allAlerts()).toEqual([]);
  });

  // The agent's container details say nothing about the host.
  it('keeps the stored host details, and sends nothing, when the agent registers without Docker', async () => {
    const s = await newServer();
    const saved = await s.register(withoutDocker);
    expect(saved).toMatchObject({ osName: serverInfo.osName, osArch: serverInfo.osArch, dockerVersion: '29.6.2' });
    expect(await s.allAlerts()).toEqual([]);

    // Docker was upgraded meanwhile: still compared with the version stored before.
    await s.register({ dockerVersion: '29.7.0' });
    expect((await s.alerts('H5')).map((a) => a.message)).toEqual([`${s.name}: Docker 29.6.2 → 29.7.0`]);
    expect(await s.alerts('H4')).toEqual([]);
  });

  it('keeps a stored value Docker returned as "Unknown", and sends nothing for it', async () => {
    const s = await newServer();
    const saved = await s.register({ osKernel: 'Unknown' });
    expect(saved.osKernel).toBe(serverInfo.osKernel);
    expect(await s.allAlerts()).toEqual([]);
  });

  it('sends H5 with the old and new values when Docker changes', async () => {
    const s = await newServer();
    await s.register({ dockerVersion: '29.7.0' });
    expect((await s.alerts('H5')).map((a) => a.message)).toEqual([`${s.name}: Docker 29.6.2 → 29.7.0`]);
    expect(await s.alerts('H4')).toEqual([]);
  });

  it('sends nothing for a server first registered without Docker, and then stores the host details', async () => {
    const s = await newServer({ ...serverInfo, ...withoutDocker });
    expect(await prisma.server.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ osName: null, dockerVersion: null });
    const saved = await s.register(serverInfo);
    expect(saved).toMatchObject({ osName: serverInfo.osName, dockerVersion: '29.6.2' });
    expect(await s.allAlerts()).toEqual([]);
  });
});

describe('H6 New server', () => {
  const container = (n: number): ContainerInfo => ({
    containerId: `vitesthost${n.toString().padStart(2, '0')}`,
    name: `vitest-host-${n}`,
    image: 'atlas:0.17.6',
    imageId: 'sha256:1',
    imageTags: ['atlas:0.17.6'],
    status: 'running',
    health: null,
    ports: '-',
    labels: {},
    networks: [],
    startedAt: '2026-12-19T10:00:00.000Z',
    finishedAt: null,
    exitCode: null,
    oomKilled: false,
    restartCount: 0,
    stopRequest: null,
  });

  it("is sent once, with the first container report, and none of the server's containers are new (C6)", async () => {
    const s = await newServer();
    await s.report([container(1), container(2), container(3)]);
    await s.report([container(1), container(2), container(3), container(4)]); // a later report: C6 only

    const alerts = await s.allAlerts();
    expect(alerts.map((a) => [a.code, a.severity, a.message])).toEqual([
      ['H6', 'info', `New server detected: ${s.name} (3 containers)`],
      ['C6', 'info', `New container on ${s.name}: vitest-host-4`],
    ]);
  });

  it('is not sent for a server Neon already knew (restarts, reconnections, this release)', async () => {
    const s = await newServer();
    await prisma.server.update({ where: { id: s.id }, data: { containersSeenAt: new Date() } });
    await s.report([container(1)]);
    expect(await s.alerts('H6')).toEqual([]);
  });
});
