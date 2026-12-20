import { describe, expect, it } from 'vitest';
import { formatDuration, gapSubjectKey, hostDetails, monitoringGapMessage, newServerMessage, versionChanges, type HostVersions } from './host-rules';

// docs/alerts.md section 6, H3 to H6: the parts of the host alerts that need
// no database. host.ts applies them (tested in host-alerts.int.test.ts).

// Values as Docker reports them for the host (the agent's getHostOsInfo).
const before: HostVersions = { osName: 'Ubuntu 24.04.1 LTS', osKernel: '6.8.0-49-generic', dockerVersion: '29.6.2' };

describe('H4 OS version changed and H5 Docker version changed', () => {
  it('sends nothing when nothing changed (agent restart, token renewal)', () => {
    expect(versionChanges('server4', before, { ...before })).toEqual([]);
  });

  it('H4 on a new OS version, with the old and new values', () => {
    expect(versionChanges('server4', before, { ...before, osName: 'Ubuntu 24.04.2 LTS' })).toEqual([
      { code: 'H4', message: 'server4: OS Ubuntu 24.04.1 LTS → Ubuntu 24.04.2 LTS' },
    ]);
  });

  it('H4 on a new kernel', () => {
    expect(versionChanges('server4', before, { ...before, osKernel: '6.8.0-51-generic' })).toEqual([
      { code: 'H4', message: 'server4: kernel 6.8.0-49-generic → 6.8.0-51-generic' },
    ]);
  });

  it('one H4 when the OS and kernel both change', () => {
    expect(versionChanges('server4', before, { ...before, osName: 'Ubuntu 24.10', osKernel: '6.11.0-8-generic' })).toEqual([
      { code: 'H4', message: 'server4: OS Ubuntu 24.04.1 LTS → Ubuntu 24.10, kernel 6.8.0-49-generic → 6.11.0-8-generic' },
    ]);
  });

  it('H5 on a new Docker version', () => {
    expect(versionChanges('server4', before, { ...before, dockerVersion: '29.7.0' })).toEqual([
      { code: 'H5', message: 'server4: Docker 29.6.2 → 29.7.0' },
    ]);
  });

  it('H4 and H5 together when both change', () => {
    const events = versionChanges('server4', before, { ...before, osName: 'Ubuntu 24.10', dockerVersion: '29.7.0' });
    expect(events.map((e) => e.code)).toEqual(['H4', 'H5']);
  });

  // Nothing to compare with: a new server, or an older agent that sent none.
  it.each(['osName', 'osKernel', 'dockerVersion'] as const)('sends nothing when %s was not known before', (key) => {
    expect(versionChanges('server4', { ...before, [key]: null }, { ...before, [key]: 'something new' })).toEqual([]);
  });

  it.each(['osName', 'osKernel', 'dockerVersion'] as const)('sends nothing when %s is not reported now', (key) => {
    expect(versionChanges('server4', before, { ...before, [key]: null })).toEqual([]);
  });
});

// The agent runs in Docker and reads the host's details from Docker. When it
// can't, it sends its own container's OS and no Docker version.
describe('host details in a registration', () => {
  const fromDocker = { osName: 'Ubuntu 24.04.1 LTS', osKernel: '6.8.0-49-generic', osArch: 'x86_64', dockerVersion: '29.6.2' };

  it('are the values Docker gave', () => {
    expect(hostDetails({ ...fromDocker, osVersion: '3.20.3' } as typeof fromDocker)).toEqual(fromDocker);
  });

  it.each([
    ['no Docker version', null],
    ['Docker version "Unknown"', 'Unknown'],
    ['Docker version left out (older agent)', undefined],
  ])('are none with %s: the rest is the container, not the host', (_label, dockerVersion) => {
    expect(hostDetails({ osName: 'Alpine Linux', osKernel: '6.8.0-49-generic', osArch: 'x64', dockerVersion })).toBeNull();
  });

  it('leave out a single value Docker returned as "Unknown"', () => {
    expect(hostDetails({ ...fromDocker, osKernel: 'Unknown' })).toEqual({ ...fromDocker, osKernel: null });
  });
});

describe('H3 Monitoring gap', () => {
  it.each([
    [10_000, '10 s'],
    [59_400, '59 s'],
    [60_000, '1 min'],
    [12 * 60_000 + 20_000, '12 min'],
    [60 * 60_000, '1 h'],
    [125 * 60_000, '2 h 5 min'],
  ])('says how long: %i ms → %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it('names the server and the length of the gap', () => {
    const from = new Date('2026-11-25T14:02:00Z');
    const to = new Date('2026-11-25T14:14:00Z');
    expect(monitoringGapMessage('server4', from, to)).toBe('server4: lost contact with Docker for 12 min');
  });

  it('gives the same gap the same subject key whatever form its times arrived in', () => {
    const key = gapSubjectKey(new Date('2026-11-25T14:02:00+00:00'), new Date('2026-11-25T14:05:30Z'));
    expect(key).toBe(gapSubjectKey(new Date('2026-11-25T14:02:00.000Z'), new Date('2026-11-25T14:05:30.000Z')));
  });
});

describe('H6 New server', () => {
  it.each([
    [12, 'New server detected: server4 (12 containers)'],
    [1, 'New server detected: server4 (1 container)'],
    [0, 'New server detected: server4 (0 containers)'],
  ])('%i containers', (count, message) => {
    expect(newServerMessage('server4', count)).toBe(message);
  });
});
