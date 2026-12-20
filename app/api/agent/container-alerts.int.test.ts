import { randomUUID } from 'crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import type { ContainerInfo } from '@neon/shared';
import { prisma } from '@/lib/prisma';
import { signAgentToken } from '@/lib/auth/jwt';
import { CONTAINER_ALERTS_LOCK, processContainerReport, resolveEndedCrashLoops } from '@/lib/alerts/containers';
import { getAlertRules } from '@/lib/data/alert-rules';
import { POST as containersReport } from './containers/route';

// docs/alerts.md section 6 (C1-C7) through the containers endpoint and the
// database: what the rules decide is stored as alerts, notifications and
// activity, and what Neon knows is kept between reports. The rules themselves
// are tested in lib/alerts/container-rules.test.ts. Each test uses its own
// server, deleted afterwards with everything that belongs to it.

process.env.JWT_SECRET = `vitest-${randomUUID()}`;

const servers: number[] = [];

async function newServer() {
  const server = await prisma.server.create({ data: { name: `vitest-container-alerts-${randomUUID()}` } });
  servers.push(server.id);
  const token = await signAgentToken({ serverId: server.id, serverName: server.name });
  const report = async (containers: ContainerInfo[]) => {
    const res = await containersReport(
      new NextRequest('http://localhost:3005/api/agent/containers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ containers }),
      }),
    );
    expect(res.status).toBe(200);
  };
  return { server, report };
}

afterAll(async () => {
  await prisma.server.deleteMany({ where: { id: { in: servers } } });
  await prisma.$disconnect();
});

/** An ISO time this many minutes ago: crash-loop windows are counted back from now. */
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

let project: string;
beforeEach(() => {
  project = `vitest${randomUUID().slice(0, 8)}`;
});

function container(over: Partial<ContainerInfo> = {}): ContainerInfo {
  return {
    containerId: 'aaaaaaaaaaaa',
    name: `${project}-web-1`,
    image: 'atlas:0.17.6',
    imageId: 'sha256:1',
    imageTags: ['atlas:0.17.6'],
    status: 'running',
    health: null,
    ports: '-',
    labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': 'web' },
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

// Container alerts only: a server's first report also sends H6 (tested in host-alerts.int.test.ts).
const alertsFor = (serverId: number) =>
  prisma.alert.findMany({
    where: { serverId, code: { startsWith: 'C' } },
    orderBy: { id: 'asc' },
    include: { notifications: { orderBy: { id: 'asc' } }, activities: { orderBy: { id: 'asc' } } },
  });

describe('a report through the endpoint', () => {
  // Criteria 2, 4 and 20's automated half: stop, then start.
  it('stores C1 with its notification and activity, then resolves it', async () => {
    const { server, report } = await newServer();
    await report([container()]);
    await report([container({ status: 'exited', finishedAt: '2026-11-27T12:05:00.000Z', stopRequest: 'stop' })]);

    let [alert] = await alertsFor(server.id);
    expect(alert).toMatchObject({
      code: 'C1',
      severity: 'critical',
      status: 'open',
      subjectKey: `compose:${project}:web`,
      message: `web on ${server.name} is down: stopped`,
      openedAt: new Date('2026-11-27T12:05:00.000Z'),
    });
    expect(alert.notifications).toEqual([expect.objectContaining({ kind: 'opened', severity: 'critical', status: 'pending' })]);
    const service = await prisma.service.findFirstOrThrow({ where: { serverId: server.id } });
    expect(alert.activities).toEqual([expect.objectContaining({ eventType: 'alert_opened', serviceId: service.id })]);

    await report([container({ startedAt: '2026-11-27T12:06:00.000Z', finishedAt: '2026-11-27T12:05:00.000Z' })]);
    [alert] = await alertsFor(server.id);
    expect(alert).toMatchObject({ status: 'resolved', resolvedAt: new Date('2026-11-27T12:06:00.000Z') });
    expect(alert.notifications.map((n) => [n.kind, n.severity])).toEqual([
      ['opened', 'critical'],
      ['resolved', 'info'],
    ]);
  });

  // Criterion 17: the server's first report seeds what Neon knows silently.
  it('the first report sends only H6 and marks the server as seen; the next one compares against it', async () => {
    const { server, report } = await newServer();
    await report([container()]);
    expect((await prisma.alert.findMany({ where: { serverId: server.id } })).map((a) => a.code)).toEqual(['H6']);
    expect((await prisma.server.findUniqueOrThrow({ where: { id: server.id } })).containersSeenAt).not.toBeNull();
    expect(await prisma.serviceState.findMany({ where: { serverId: server.id } })).toEqual([
      expect.objectContaining({ subjectKey: `compose:${project}:web`, runningVersion: '0.17.6' }),
    ]);

    const db = container({ containerId: 'dddddddddddd', name: `${project}-db-1` });
    db.labels = { ...db.labels, 'com.docker.compose.service': 'db' };
    await report([container(), db]);
    expect((await alertsFor(server.id)).map((a) => a.code)).toEqual(['C6']);
  });

  // Criterion 12: C5. Neon keeps what it knew, so a service that comes back
  // is not new and C7 compares with the version it last ran.
  it('a removed service records C5 and is remembered; back on a new version it records C7, not C6', async () => {
    const { server, report } = await newServer();
    await report([container()]);
    await report([]);
    expect((await alertsFor(server.id)).map((a) => [a.code, a.status])).toEqual([['C5', 'resolved']]);
    expect(await prisma.serviceState.findMany({ where: { serverId: server.id } })).toEqual([
      expect.objectContaining({ containerId: null, runningVersion: '0.17.6' }),
    ]);

    await report([container({ containerId: 'bbbbbbbbbbbb', imageTags: ['atlas:0.17.7'] })]);
    expect((await alertsFor(server.id)).map((a) => a.code)).toEqual(['C5', 'C7']);
  });

  // The agent forgets stop requests when it restarts; Neon keeps the one it
  // stored for that exit, and the alerts use it too.
  it('a stop the agent no longer remembers is still a stop, not a crash', async () => {
    const { server, report } = await newServer();
    await report([container()]);
    const finishedAt = '2026-11-27T12:05:00.000Z';
    // Neon stored the stop with this exit, but its alerts never saw the exit.
    await prisma.container.updateMany({
      where: { serverId: server.id },
      data: { status: 'exited', finishedAt: new Date(finishedAt), stopRequest: 'stop' },
    });

    await report([container({ status: 'exited', finishedAt, exitCode: 143, stopRequest: null })]);
    const [c1] = await alertsFor(server.id);
    expect(c1).toMatchObject({ code: 'C1', message: expect.stringContaining('down: stopped') });
    expect((await prisma.serviceState.findFirstOrThrow({ where: { serverId: server.id } })).crashTimes).toEqual([]);
  });

  it('the version Neon shows is the running container’s while a deploy lists both', async () => {
    const { server, report } = await newServer();
    const fresh = container({ containerId: 'bbbbbbbbbbbb', status: 'exited', startedAt: null, imageTags: ['atlas:0.17.7'] });
    // The new container listed first, as Docker may list it.
    await report([fresh, container()]);
    const service = await prisma.service.findFirstOrThrow({ where: { serverId: server.id } });
    expect(service.version).toBe('0.17.6');
  });
});

// Criterion 18: two reports for one server arriving together.
describe('reports arriving together', () => {
  it('open one C1 and count one crash', async () => {
    const { server, report } = await newServer();
    await report([container()]);
    const crashed = container({ status: 'restarting', restartCount: 1, exitCode: 1, finishedAt: ago(0.1) });
    // Straight to the alert step: through the endpoint, its own writes keep
    // the two from overlapping, so a race would rarely show.
    await Promise.all([
      processContainerReport(server.id, server.name, [crashed]),
      processContainerReport(server.id, server.name, [crashed]),
    ]);

    expect((await alertsFor(server.id)).map((a) => a.code)).toEqual(['C1']);
    const state = await prisma.serviceState.findFirstOrThrow({ where: { serverId: server.id } });
    expect(state.crashTimes).toHaveLength(1);
  });

  it('record one C6 for a new service, not one each', async () => {
    const { server, report } = await newServer();
    await report([container()]);
    const db = container({ containerId: 'dddddddddddd', name: `${project}-db-1` });
    db.labels = { ...db.labels, 'com.docker.compose.service': 'db' };
    await Promise.all([
      processContainerReport(server.id, server.name, [container(), db]),
      processContainerReport(server.id, server.name, [container(), db]),
    ]);
    expect((await alertsFor(server.id)).map((a) => a.code)).toEqual(['C6']);
  });
});

// Finding 2 of the review: work on one server takes turns through a lock in
// the database, so it holds across module copies and processes, not only
// within this one.
describe('the server lock', () => {
  /** Whether a connection is waiting for this server's lock. */
  const waiting = async (serverId: number) =>
    (
      await prisma.$queryRaw<{ a: number; b: number }[]>`
        SELECT classid::int AS a, objid::int AS b FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
    ).some((l) => l.a === CONTAINER_ALERTS_LOCK && l.b === serverId);

  it('a report waits while another connection holds the server’s lock, then runs', async () => {
    const { server, report } = await newServer();
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CONTAINER_ALERTS_LOCK}::int, ${server.id}::int)`;
        locked();
        await released;
      },
      { timeout: 20_000 },
    );
    await isLocked;

    let finished = false;
    const pending = report([container()]).then(() => (finished = true));
    for (let i = 0; !(await waiting(server.id)); i++) {
      if (i > 100) throw new Error('the report never waited for the lock');
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(finished).toBe(false);
    expect(await prisma.serviceState.count({ where: { serverId: server.id } })).toBe(0);

    release();
    await holder;
    await pending;
    expect(await prisma.serviceState.count({ where: { serverId: server.id } })).toBe(1);
  });
});

// Criterion 9: the scheduled check ends a crash loop.
describe('the scheduled check', () => {
  it('resolves C2 once the service has stayed up for the window, and not before', async () => {
    const { server, report } = await newServer();
    // The window and crash count are whatever the dev database has.
    const rules = await getAlertRules();
    const startedAt = ago(0.5);
    await report([container({ startedAt: ago(30) })]);
    await report([container({ restartCount: rules.crashLoopCount, startedAt, finishedAt: ago(0.6) })]);
    expect((await alertsFor(server.id)).map((a) => [a.code, a.status])).toEqual([['C2', 'open']]);

    const ends = new Date(startedAt).getTime() + rules.crashLoopWindowMinutes * 60_000;
    await resolveEndedCrashLoops(new Date(ends - 1000));
    expect((await alertsFor(server.id))[0].status).toBe('open');

    await resolveEndedCrashLoops(new Date(ends));
    const [c2] = await alertsFor(server.id);
    expect(c2.status).toBe('resolved');
    expect(c2.notifications.map((n) => n.kind)).toEqual(['opened', 'resolved']);
  });
});
