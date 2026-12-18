import type { ContainerInfo } from '@neon/shared';

// How Neon groups containers into services, shared by the containers endpoint
// and the container alerts.

export const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';
export const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service';
export const NEON_TYPE_LABEL = 'neon.type';
export const NEON_NAME_LABEL = 'neon.name';

/**
 * The alert subject for a container's service (docs/alerts.md section 5,
 * "Subjects that are recreated"): the Compose project and service, or the
 * container name for containers not run by Compose. Never the Docker ID, so
 * a deploy's replacement container has the same subject.
 */
export function serviceSubjectKey(container: ContainerInfo): string {
  const project = container.labels[COMPOSE_PROJECT_LABEL];
  const service = container.labels[COMPOSE_SERVICE_LABEL];
  return project && service ? `compose:${project}:${service}` : `container:${container.name}`;
}

/** The name Neon shows for the service: the neon.name label, the Compose service, or the container name. */
export function serviceDisplayName(container: ContainerInfo): string {
  return (
    container.labels[NEON_NAME_LABEL] ||
    container.labels[COMPOSE_SERVICE_LABEL] ||
    container.name
  );
}

/** Whether the service is a one-off job (neon.type=task). */
export function isTaskService(container: ContainerInfo): boolean {
  return container.labels[NEON_TYPE_LABEL]?.toLowerCase() === 'task';
}

const time = (value: string | null) => (value ? new Date(value).getTime() : -Infinity);

/**
 * The container that stands for a service when it has more than one, as
 * during a deploy (the new container exists before the old one is removed):
 * a running one if any, otherwise the one that stopped most recently.
 */
export function representativeContainer(containers: ContainerInfo[]): ContainerInfo | undefined {
  const active = (c: ContainerInfo) => c.status === 'running' || c.status === 'paused';
  return [...containers].sort((a, b) => {
    if (active(a) !== active(b)) return active(a) ? -1 : 1;
    return active(a) ? time(b.startedAt) - time(a.startedAt) : time(b.finishedAt) - time(a.finishedAt);
  })[0];
}

/**
 * Extract a clean version number from Docker image tags
 * Examples:
 *   ["mysql:8.0.15", "mysql:8", "mysql:latest"] -> "8.0.15"
 *   ["nginx:1.25.3-alpine", "nginx:latest"] -> "1.25.3"
 *   ["redis:7.2-bookworm", "redis:7", "redis:latest"] -> "7.2"
 */
export function extractVersionFromTags(imageTags: string[]): string | null {
  if (!imageTags || imageTags.length === 0) return null;

  // Extract tag portions (after the colon)
  const tags = imageTags
    .map((t) => t.split(':')[1])
    .filter(Boolean)
    .filter((t) => t !== 'latest');

  if (tags.length === 0) return null;

  // Score each tag by specificity (more version segments = more specific)
  const scoredTags = tags.map((tag) => {
    // Extract version number pattern, ignoring any suffix
    const versionMatch = tag.match(/^v?(\d+(?:\.\d+)*)/);
    if (!versionMatch) return { score: 0, version: null };

    const version = versionMatch[1];
    const segments = version.split('.').length;

    return { score: segments, version };
  });

  // Sort by score descending (most specific first)
  scoredTags.sort((a, b) => b.score - a.score);

  // Return the most specific version
  const best = scoredTags.find((t) => t.version);
  return best?.version || null;
}
