import { describe, expect, it } from 'vitest';
import type { ContainerInfo } from '@neon/shared';
import { representativeContainer, serviceSubjectKey } from './services';

// Which container stands for a service, and its alert subject
// (docs/alerts.md section 5, "Subjects that are recreated").

function container(id: string, over: Partial<ContainerInfo> = {}): ContainerInfo {
  return {
    containerId: id, name: `web-${id}`, image: 'web', imageId: null, imageTags: [], status: 'exited',
    health: null, ports: '-', labels: {}, networks: [], startedAt: null, finishedAt: null,
    exitCode: 0, oomKilled: false, restartCount: 0, stopRequest: null, ...over,
  };
}

describe('representativeContainer', () => {
  const running = container('running', { status: 'running', startedAt: '2026-11-27T12:00:00Z' });
  const created = container('created');
  const stoppedEarly = container('early', { finishedAt: '2026-11-27T11:00:00Z' });
  const stoppedLate = container('late', { finishedAt: '2026-11-27T11:30:00Z' });

  it.each([
    ['a running one over a never-started one, in either order', [created, running], 'running'],
    ['a running one over a never-started one, in either order', [running, created], 'running'],
    ['a running one over a stopped one', [stoppedLate, running], 'running'],
    ['a paused one over a stopped one', [stoppedLate, container('paused', { status: 'paused' })], 'paused'],
    ['the most recently stopped when none runs', [stoppedEarly, stoppedLate], 'late'],
    ['the most recently stopped when none runs', [stoppedLate, stoppedEarly], 'late'],
    ['a stopped one over a never-started one', [created, stoppedEarly], 'early'],
  ])('picks %s', (_label, containers, expected) => {
    expect(representativeContainer(containers)?.containerId).toBe(expected);
  });

  it('is undefined for no containers', () => {
    expect(representativeContainer([])).toBeUndefined();
  });
});

describe('serviceSubjectKey', () => {
  it('a Compose container is keyed on its project and service', () => {
    const c = container('a', { labels: { 'com.docker.compose.project': 'atlas', 'com.docker.compose.service': 'web' } });
    expect(serviceSubjectKey(c)).toBe('compose:atlas:web');
  });

  it('any other container is keyed on its name, not its ID', () => {
    expect(serviceSubjectKey(container('a', { name: 'portainer' }))).toBe('container:portainer');
  });
});
