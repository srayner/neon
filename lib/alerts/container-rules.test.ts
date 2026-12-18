import { describe, expect, it } from 'vitest';
import type { ContainerInfo } from '@neon/shared';
import { DEFAULT_ALERT_RULES } from './rules';
import {
  crashLoopsEnded,
  evaluateContainerReport,
  type ContainerAlertAction,
  type ContainerConditionCode,
  type ServiceSnapshot,
} from './container-rules';
import deploy from './fixtures/compose-redeploy.json';

// docs/alerts.md section 6, C1 to C7, and section 8.1: the server's container
// rules on their own, no database. Each test names the alert ID it checks.

const T0 = new Date('2026-11-27T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const iso = (seconds: number) => at(seconds).toISOString();

/** A running Compose container of service "atlas/web", unless overridden. */
function container(over: Partial<ContainerInfo> = {}, labels: Record<string, string> = {}): ContainerInfo {
  return {
    containerId: 'aaaaaaaaaaaa',
    name: 'atlas-web-1',
    image: 'atlas:0.17.6',
    imageId: 'sha256:1',
    imageTags: ['atlas:0.17.6'],
    status: 'running',
    health: null,
    ports: '-',
    labels: { 'com.docker.compose.project': 'atlas', 'com.docker.compose.service': 'web', ...labels },
    networks: [],
    startedAt: iso(0),
    finishedAt: null,
    exitCode: 0,
    oomKilled: false,
    restartCount: 0,
    stopRequest: null,
    ...over,
  };
}

const KEY = 'compose:atlas:web';

type Open = { code: ContainerConditionCode; key: string }[];

/**
 * Feeds reports one after another, carrying state and open alerts between
 * them, as Neon does. The first report is a first sighting unless told
 * otherwise, so each scenario starts from a known state.
 */
function run(reports: { containers: ContainerInfo[]; now?: Date }[], opts: { firstSighting?: boolean; rules?: typeof DEFAULT_ALERT_RULES; open?: Open } = {}) {
  let previous: ServiceSnapshot[] = [];
  let open: Open = opts.open ?? [];
  let firstSighting = opts.firstSighting ?? true;
  const perReport: ContainerAlertAction[][] = [];
  reports.forEach(({ containers, now }, i) => {
    const result = evaluateContainerReport({
      serverName: 'saturn',
      previous,
      containers,
      open,
      rules: opts.rules ?? DEFAULT_ALERT_RULES,
      now: now ?? at(i * 10),
      firstSighting,
    });
    for (const a of result.actions) {
      if (a.type === 'open') open = [...open, { code: a.code, key: a.key }];
      if (a.type === 'resolve') open = open.filter((o) => !(o.code === a.code && o.key === a.key));
    }
    previous = result.states;
    firstSighting = false;
    perReport.push(result.actions);
  });
  return { perReport, actions: perReport.flat(), open, states: previous };
}

/** Reports start from a known, running service. */
const runFromRunning = (reports: Parameters<typeof run>[0], opts: Parameters<typeof run>[1] = {}) => {
  const { perReport, open, states } = run([{ containers: [container()] }, ...reports], opts);
  return { actions: perReport.slice(1).flat(), open, states };
};

const summary = (actions: ContainerAlertAction[]) =>
  actions.map((a) => `${a.type} ${a.code}${a.type === 'resolve' ? '' : `: ${a.message}`}`);

// Criterion 1: subjects are services, so a replacement container resolves the
// alert its predecessor opened.
describe('subjects (section 5)', () => {
  it('C1 opened by one container is resolved by its replacement', () => {
    const { actions } = runFromRunning([
      { containers: [container({ status: 'exited', finishedAt: iso(5), stopRequest: 'stop' })] },
      { containers: [container({ containerId: 'bbbbbbbbbbbb', startedAt: iso(15) })] },
    ]);
    expect(summary(actions)).toEqual(['open C1: web on saturn is down: stopped', 'resolve C1']);
    expect(actions.every((a) => a.key === KEY)).toBe(true);
  });

  it('a container not run by Compose is keyed on its name, so recreating it keeps the subject', () => {
    const plain = (over: Partial<ContainerInfo>) => ({ ...container(over), name: 'portainer', labels: {} });
    const { perReport } = run([
      { containers: [plain({})] },
      { containers: [plain({ status: 'exited', finishedAt: iso(5), stopRequest: 'kill' })] },
      { containers: [plain({ containerId: 'cccccccccccc', startedAt: iso(15) })] },
    ]);
    expect(perReport[1]).toEqual([expect.objectContaining({ type: 'open', code: 'C1', key: 'container:portainer' })]);
    expect(perReport[2]).toEqual([expect.objectContaining({ type: 'resolve', code: 'C1', key: 'container:portainer' })]);
  });
});

// Criterion 2: C1 opens when a running container stops, and says why.
describe('C1 container down', () => {
  it.each([
    ['docker stop', { stopRequest: 'stop' as const, exitCode: 143 }, 'stopped'],
    ['docker kill', { stopRequest: 'kill' as const, exitCode: 137 }, 'killed'],
    ['out of memory', { oomKilled: true, exitCode: 137 }, 'out of memory'],
    ['a crash', { exitCode: 3 }, 'crashed (exit code 3)'],
    ['exiting by itself with code 0', { exitCode: 0 }, 'exited'],
  ])('opens at the exit time after %s', (_label, over, reason) => {
    const { actions } = runFromRunning([{ containers: [container({ status: 'exited', finishedAt: iso(5), ...over })] }]);
    expect(actions).toEqual([
      { type: 'open', code: 'C1', key: KEY, message: `web on saturn is down: ${reason}`, at: at(5) },
    ]);
  });

  it('names the service by its neon.name label when it has one', () => {
    const named = (over: Partial<ContainerInfo>) => container(over, { 'neon.name': 'Atlas' });
    const { actions } = run([
      { containers: [named({})] },
      { containers: [named({ status: 'exited', finishedAt: iso(5), stopRequest: 'stop' })] },
    ]);
    expect(summary(actions)).toEqual(['open C1: Atlas on saturn is down: stopped']);
  });

  // Criterion 3.
  it('a task service that exits with code 0 raises nothing', () => {
    const task = (over: Partial<ContainerInfo>) => container(over, { 'neon.type': 'task' });
    const { actions } = run([
      { containers: [task({})] },
      { containers: [task({ status: 'exited', finishedAt: iso(5), exitCode: 0 })] },
    ]);
    expect(actions).toEqual([]);
  });

  it('a task service that fails still raises C1', () => {
    const task = (over: Partial<ContainerInfo>) => container(over, { 'neon.type': 'task' });
    const { actions } = run([
      { containers: [task({})] },
      { containers: [task({ status: 'exited', finishedAt: iso(5), exitCode: 1 })] },
    ]);
    expect(summary(actions)).toEqual(['open C1: web on saturn is down: crashed (exit code 1)']);
  });

  // Criterion 4.
  it('resolves at the start time when the container runs again', () => {
    const { actions } = runFromRunning([
      { containers: [container({ status: 'exited', finishedAt: iso(5), stopRequest: 'stop' })] },
      { containers: [container({ startedAt: iso(12), finishedAt: iso(5) })] },
    ]);
    expect(actions.at(-1)).toEqual({ type: 'resolve', code: 'C1', key: KEY, at: at(12) });
  });

  // Criterion 5.
  it.each([
    ['docker restart (same container, new start time)', { startedAt: iso(8), finishedAt: iso(7) }, 'stopped', at(7)],
    ['a restart-policy restart (restart count rose)', { startedAt: iso(8), finishedAt: iso(7), restartCount: 1 }, 'crashed', at(7)],
    ['a replacement container', { containerId: 'bbbbbbbbbbbb', startedAt: iso(8) }, 'stopped', at(8)],
  ])('a stop and start between two reports still opens and resolves C1: %s', (_label, over, reason, openedAt) => {
    const { actions } = runFromRunning([{ containers: [container(over)] }]);
    expect(actions).toEqual([
      { type: 'open', code: 'C1', key: KEY, message: `web on saturn is down: ${reason}`, at: openedAt },
      { type: 'resolve', code: 'C1', key: KEY, at: at(8) },
    ]);
  });

  it('a report that changes nothing raises nothing', () => {
    const { actions } = runFromRunning([{ containers: [container()] }, { containers: [container()] }]);
    expect(actions).toEqual([]);
  });

  // Criterion 6.
  it('is not sent again while the container stays down', () => {
    const down = container({ status: 'exited', finishedAt: iso(5), stopRequest: 'stop' });
    const { actions } = runFromRunning([{ containers: [down] }, { containers: [down] }, { containers: [down] }]);
    expect(summary(actions)).toEqual(['open C1: web on saturn is down: stopped']);
  });

  it('a container that was never running raises no C1', () => {
    const { actions } = run([
      { containers: [container({ status: 'exited', startedAt: null })] },
      { containers: [container({ status: 'exited', startedAt: null })] },
    ]);
    expect(actions).toEqual([]);
  });
});

// Criteria 7-9: crash loops.
describe('C2 crash loop', () => {
  /** A crash under a restart policy, seen while Docker restarts it. */
  const crash = (n: number, t: number) =>
    container({ status: 'restarting', restartCount: n, exitCode: 1, finishedAt: iso(t) });
  const back = (n: number, t: number) =>
    container({ restartCount: n, startedAt: iso(t + 1), finishedAt: iso(t) });

  it('opens on the third crash within 5 minutes, at the time of that crash', () => {
    const { actions } = runFromRunning([
      { containers: [crash(1, 20)], now: at(21) },
      { containers: [back(1, 20)], now: at(22) },
      { containers: [crash(2, 40)], now: at(41) },
      { containers: [back(2, 40)], now: at(42) },
      { containers: [crash(3, 60)], now: at(61) },
    ]);
    // Criterion 8 too: before the loop, each crash opens C1 and each restart
    // resolves it; once C2 is open, the crash that opened it sends no C1.
    expect(summary(actions)).toEqual([
      'open C1: web on saturn is down: crashed (exit code 1)',
      'resolve C1',
      'open C1: web on saturn is down: crashed (exit code 1)',
      'resolve C1',
      'open C2: web on saturn is crash-looping: 3 crashes in 5 minutes',
    ]);
    expect(actions.at(-1)!.at).toEqual(at(60));
  });

  it('counts crashes that happened between two reports from the restart count', () => {
    const { actions } = runFromRunning([{ containers: [back(3, 50)], now: at(55) }]);
    expect(summary(actions)).toEqual(['open C2: web on saturn is crash-looping: 3 crashes in 5 minutes']);
  });

  it('crashes spread wider than the window do not open it', () => {
    const { actions } = runFromRunning([
      { containers: [back(1, 0)], now: at(10) },
      { containers: [back(2, 200)], now: at(210) },
      { containers: [back(3, 400)], now: at(410) },
    ]);
    expect(actions.map((a) => a.code)).not.toContain('C2');
  });

  it('follows the settings: 2 crashes in 1 minute', () => {
    const rules = { ...DEFAULT_ALERT_RULES, crashLoopCount: 2, crashLoopWindowMinutes: 1 };
    const { actions } = runFromRunning([{ containers: [back(2, 30)], now: at(35) }], { rules });
    expect(summary(actions)).toEqual(['open C2: web on saturn is crash-looping: 2 crashes in 1 minutes']);
  });

  it.each([
    ['docker stop', 'stop' as const],
    ['docker kill', 'kill' as const],
  ])('a %s is not a crash', (_label, stopRequest) => {
    const rules = { ...DEFAULT_ALERT_RULES, crashLoopCount: 1 };
    const stopped = container({ status: 'exited', finishedAt: iso(5), stopRequest, exitCode: 137 });
    const { actions } = runFromRunning([{ containers: [stopped] }], { rules });
    expect(actions.map((a) => a.code)).not.toContain('C2');
  });

  it('a crash seen while down and again once restarted counts once', () => {
    const rules = { ...DEFAULT_ALERT_RULES, crashLoopCount: 2 };
    const { actions } = runFromRunning([
      { containers: [crash(1, 20)], now: at(21) },
      { containers: [back(1, 20)], now: at(22) },
      { containers: [back(1, 20)], now: at(30) },
    ], { rules });
    expect(actions.map((a) => a.code)).not.toContain('C2');
  });

  it('a container Neon has not seen before brings no past crashes with it', () => {
    // Docker's restart count covers the container's whole life, not crashes Neon saw.
    const restarted = container({ restartCount: 12, startedAt: iso(-20), finishedAt: iso(-30) });
    for (const firstSighting of [true, false]) {
      const { actions } = run([{ containers: [restarted], now: at(0) }], { firstSighting });
      expect(actions.map((a) => a.code)).not.toContain('C2');
    }
    // A new service on a known server, and a deploy's new container, likewise.
    const { actions } = runFromRunning([{ containers: [{ ...restarted, containerId: 'bbbbbbbbbbbb' }], now: at(10) }]);
    expect(actions.map((a) => a.code)).not.toContain('C2');
  });

  it('while open, further crashes send nothing', () => {
    const { actions } = runFromRunning([
      { containers: [back(3, 50)], now: at(55) },
      { containers: [crash(4, 70)], now: at(71) },
      { containers: [back(4, 70)], now: at(72) },
    ]);
    expect(summary(actions)).toEqual(['open C2: web on saturn is crash-looping: 3 crashes in 5 minutes']);
  });

  // Criterion 9: resolved by the scheduled check.
  describe('ending (scheduled check)', () => {
    const state = (over: Partial<ServiceSnapshot>): ServiceSnapshot => ({
      key: KEY,
      name: 'web',
      containerId: 'aaaaaaaaaaaa',
      status: 'running',
      health: null,
      startedAt: at(61),
      finishedAt: at(60),
      restartCount: 3,
      runningVersion: '0.17.6',
      crashTimes: [at(20), at(40), at(60)],
      ...over,
    });
    const open = new Set([KEY]);

    it('resolves once the service has been up for the window since its last start and crash', () => {
      expect(crashLoopsEnded([state({})], open, DEFAULT_ALERT_RULES, at(61 + 300))).toEqual([{ key: KEY, at: at(361) }]);
    });

    it('not before', () => {
      expect(crashLoopsEnded([state({})], open, DEFAULT_ALERT_RULES, at(61 + 299))).toEqual([]);
    });

    it('stays open while the service is down', () => {
      expect(crashLoopsEnded([state({ status: 'exited' })], open, DEFAULT_ALERT_RULES, at(10_000))).toEqual([]);
    });

    it('leaves services with no open C2 alone', () => {
      expect(crashLoopsEnded([state({})], new Set(), DEFAULT_ALERT_RULES, at(10_000))).toEqual([]);
    });
  });
});

// Criteria 10 and 11.
describe('C3 unhealthy and C4 paused', () => {
  it('C3 opens when unhealthy and resolves when healthy', () => {
    const { perReport } = run([
      { containers: [container({ health: 'starting' })] },
      { containers: [container({ health: 'unhealthy' })] },
      { containers: [container({ health: 'unhealthy' })] },
      { containers: [container({ health: 'healthy' })] },
    ]);
    expect(perReport.map(summary)).toEqual([[], ['open C3: web on saturn is unhealthy'], [], ['resolve C3']]);
  });

  it('C3 resolves when the service runs a container with no health check (a deploy removed it)', () => {
    const { actions, open } = runFromRunning([
      { containers: [container({ health: 'unhealthy' })] },
      { containers: [container({ containerId: 'bbbbbbbbbbbb', startedAt: iso(25), health: null })] },
    ]);
    expect(summary(actions)).toContain('resolve C3');
    expect(open).toEqual([]);
  });

  it('C3 stays open while the container is down, as down says nothing about health', () => {
    const { open } = runFromRunning([
      { containers: [container({ health: 'unhealthy' })] },
      { containers: [container({ status: 'exited', finishedAt: iso(15), stopRequest: 'stop', health: null })] },
    ]);
    expect(open).toContainEqual({ code: 'C3', key: KEY });
  });

  it('a container without a health check never raises C3', () => {
    const { actions } = runFromRunning([{ containers: [container({ health: null })] }]);
    expect(actions).toEqual([]);
  });

  it('C4 opens when paused and resolves when unpaused, without C1', () => {
    const { perReport } = run([
      { containers: [container()] },
      { containers: [container({ status: 'paused' })] },
      { containers: [container({ status: 'paused' })] },
      { containers: [container()] },
    ]);
    expect(perReport.map(summary)).toEqual([[], ['open C4: web on saturn is paused'], [], ['resolve C4']]);
  });
});

describe('C5, C6 and C7 events', () => {
  // Criterion 12.
  it('C5 when a service has no container left; Neon still remembers it, with no container', () => {
    const { actions, states } = runFromRunning([{ containers: [] }]);
    expect(summary(actions)).toEqual(['event C5: web on saturn was removed']);
    expect(states).toEqual([expect.objectContaining({ key: KEY, containerId: null, runningVersion: '0.17.6' })]);
  });

  it('C5 is sent once while the service stays gone', () => {
    const { actions } = runFromRunning([{ containers: [] }, { containers: [] }, { containers: [] }]);
    expect(summary(actions)).toEqual(['event C5: web on saturn was removed']);
  });

  // Criterion 13.
  it('C5 resolves the open conditions of the removed service', () => {
    const { actions, open } = runFromRunning([
      { containers: [container({ status: 'paused', health: 'unhealthy' })] },
      { containers: [] },
    ]);
    expect(summary(actions)).toEqual([
      'open C3: web on saturn is unhealthy',
      'open C4: web on saturn is paused',
      'event C5: web on saturn was removed',
      'resolve C3',
      'resolve C4',
    ]);
    expect(open).toEqual([]);
  });

  it('other services are untouched by a removal', () => {
    const other = container({ containerId: 'dddddddddddd', name: 'db' }, { 'com.docker.compose.service': 'db' });
    const { actions } = run([{ containers: [container(), other] }, { containers: [other] }]);
    expect(actions).toEqual([expect.objectContaining({ code: 'C5', key: KEY })]);
  });

  // Criterion 14.
  it('C6 when a container appears for a service Neon has not seen', () => {
    const other = container({ containerId: 'dddddddddddd', name: 'db', startedAt: iso(9) }, { 'com.docker.compose.service': 'db' });
    const { actions } = runFromRunning([{ containers: [container(), other] }]);
    expect(actions).toEqual([
      { type: 'event', code: 'C6', key: 'compose:atlas:db', message: 'New container on saturn: db', at: at(9) },
    ]);
  });

  // Criterion 15.
  it('C7 when the service runs a different version', () => {
    const { actions } = runFromRunning([
      { containers: [container({ containerId: 'bbbbbbbbbbbb', imageTags: ['atlas:0.17.7'], startedAt: iso(8) })] },
    ]);
    expect(actions.at(-1)).toEqual({
      type: 'event', code: 'C7', key: KEY, message: 'web on saturn: 0.17.6 → 0.17.7', at: at(8),
    });
  });

  it('no C7 when the version is unknown or unchanged', () => {
    const { actions } = runFromRunning([
      { containers: [container({ imageTags: ['atlas:latest'] })] },
      { containers: [container()] },
    ]);
    expect(actions.map((a) => a.code)).not.toContain('C7');
  });

  it('a server Neon has seen before gets C6 for every service new to it', () => {
    const { actions } = run([{ containers: [container()] }], { firstSighting: false });
    expect(summary(actions)).toEqual(['event C6: New container on saturn: web']);
  });

  // Criterion 17.
  it('the first report from a server sends no C6 or C7, and the next one compares against it', () => {
    const { perReport } = run(
      [
        { containers: [container()] },
        { containers: [container({ containerId: 'bbbbbbbbbbbb', imageTags: ['atlas:0.17.7'], startedAt: iso(8) })] },
      ],
      { firstSighting: true },
    );
    expect(perReport[0]).toEqual([]);
    expect(perReport[1].map((a) => a.code)).toEqual(['C1', 'C1', 'C7']);
  });
});

// A service removed and then back, as when a deploy runs stop, rm -f and up -d
// (the ./deploy script) rather than letting Compose replace the container.
// Which steps a report sees depends on timing; each case is covered.
describe('a service removed and back (stop, rm, up)', () => {
  const v2 = (over: Partial<ContainerInfo> = {}) =>
    container({ containerId: 'bbbbbbbbbbbb', imageTags: ['atlas:0.17.7'], startedAt: iso(25), ...over });
  const stopped = container({ status: 'exited', finishedAt: iso(5), stopRequest: 'stop' });

  it('only the gap seen: C5, then C7 from the version it last ran, and no C6', () => {
    const { actions } = runFromRunning([{ containers: [] }, { containers: [v2()] }]);
    expect(summary(actions)).toEqual([
      'event C5: web on saturn was removed',
      'event C7: web on saturn: 0.17.6 → 0.17.7',
    ]);
  });

  it('the stop and the gap seen: C1, C5 resolving it, then C7', () => {
    const { actions } = runFromRunning([{ containers: [stopped] }, { containers: [] }, { containers: [v2()] }]);
    expect(summary(actions)).toEqual([
      'open C1: web on saturn is down: stopped',
      'event C5: web on saturn was removed',
      'resolve C1',
      'event C7: web on saturn: 0.17.6 → 0.17.7',
    ]);
  });

  it('neither seen: C1, C1 resolved, C7, as for any deploy', () => {
    const { actions } = runFromRunning([{ containers: [v2()] }]);
    expect(summary(actions)).toEqual([
      'open C1: web on saturn is down: stopped',
      'resolve C1',
      'event C7: web on saturn: 0.17.6 → 0.17.7',
    ]);
  });

  it('back on the same version: nothing after C5', () => {
    const { actions } = runFromRunning([{ containers: [] }, { containers: [v2({ imageTags: ['atlas:0.17.6'] })] }]);
    expect(summary(actions)).toEqual(['event C5: web on saturn was removed']);
  });

  it('back but not running raises no C1: it was not running before', () => {
    const { actions } = runFromRunning([
      { containers: [] },
      { containers: [v2({ status: 'exited', finishedAt: iso(30), exitCode: 1 })] },
    ]);
    expect(summary(actions)).toEqual(['event C5: web on saturn was removed']);
  });
});

// Criteria 12 and 16: a deploy recorded from real Docker (fixtures/compose-redeploy.json,
// recorded by packages/agent/src/test-support/record-compose-deploy.ts).
describe(`a Compose redeploy recorded from Docker ${deploy.docker} (Compose ${deploy.compose})`, () => {
  const reports = deploy.reports as ContainerInfo[][];
  const key = 'compose:neontestdeploy:app';

  it('the recording covers the deploy: two containers at once, then only the new one', () => {
    expect(reports.some((r) => r.length === 2)).toBe(true);
    expect(reports.at(-1)).toEqual([expect.objectContaining({ status: 'running' })]);
  });

  it('sends C1, C1 resolved, then C7, and no C5 or C6', () => {
    const { actions } = run(reports.map((containers) => ({ containers })));
    expect(actions.map((a) => `${a.type} ${a.code}`)).toEqual(['open C1', 'resolve C1', 'event C7']);
    expect(actions.every((a) => a.key === key)).toBe(true);
    expect(actions.at(-1)).toMatchObject({ message: 'app on saturn: 3.21 → 3.22' });
  });

  it('the same deploy seen only before and after (the agent was busy) still sends C1, resolved, C7', () => {
    const { actions } = run([{ containers: reports[0] }, { containers: reports.at(-1)! }]);
    expect(actions.map((a) => `${a.type} ${a.code}`)).toEqual(['open C1', 'resolve C1', 'event C7']);
  });
});
