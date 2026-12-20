// The host alert rules that need no database (docs/alerts.md section 6, H).
// host.ts applies them.

/** "45 s", "12 min", "2 h 5 min": how long a gap lasted. */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

export const offlineMessage = (serverName: string) => `${serverName} offline: no heartbeat from its agent`;

export const dockerUnreachableMessage = (serverName: string) => `${serverName}: the agent can't reach Docker`;

export const monitoringGapMessage = (serverName: string, from: Date, to: Date) =>
  `${serverName}: lost contact with Docker for ${formatDuration(to.getTime() - from.getTime())}`;

export const newServerMessage = (serverName: string, containerCount: number) =>
  `New server detected: ${serverName} (${containerCount} ${containerCount === 1 ? 'container' : 'containers'})`;

/** The H3 alert's subject key: one gap, so the same gap resent can't make a second H3. */
export const gapSubjectKey = (from: Date, to: Date) => `docker-gap:${from.toISOString()}/${to.toISOString()}`;

export interface HostVersions {
  osName: string | null;
  osKernel: string | null;
  dockerVersion: string | null;
}

/** The host details an agent registers with, read from Docker. */
export interface HostDetails extends HostVersions {
  osArch: string | null;
}

/** A value the agent couldn't read: it sends "Unknown" or leaves it out. */
const known = (value: string | null | undefined) => (value && value !== 'Unknown' ? value : null);

/**
 * The host's details from a registration, or null when it has none. The agent
 * runs in Docker and reads the host's OS, kernel and Docker version with one
 * Docker call. If that fails it sends no Docker version, and its container's
 * own OS in their place, which says nothing about the host.
 */
export function hostDetails(info: {
  osName?: string | null;
  osKernel?: string | null;
  osArch?: string | null;
  dockerVersion?: string | null;
}): HostDetails | null {
  const dockerVersion = known(info.dockerVersion);
  if (!dockerVersion) return null;
  return { osName: known(info.osName), osKernel: known(info.osKernel), osArch: known(info.osArch), dockerVersion };
}

export interface VersionEvent {
  code: 'H4' | 'H5';
  message: string;
}

/**
 * H4 and H5 for a registration. A value counts as changed only when Neon had
 * one before and has one now: a new server, or an agent that couldn't read
 * it, has nothing to compare.
 */
export function versionChanges(serverName: string, before: HostVersions, after: HostVersions): VersionEvent[] {
  const changed = (key: keyof HostVersions) =>
    before[key] != null && after[key] != null && before[key] !== after[key];
  const describe = (label: string, key: keyof HostVersions) => `${label} ${before[key]} → ${after[key]}`;

  const events: VersionEvent[] = [];
  const os = [
    changed('osName') && describe('OS', 'osName'),
    changed('osKernel') && describe('kernel', 'osKernel'),
  ].filter((part): part is string => Boolean(part));
  if (os.length > 0) events.push({ code: 'H4', message: `${serverName}: ${os.join(', ')}` });
  if (changed('dockerVersion')) events.push({ code: 'H5', message: `${serverName}: ${describe('Docker', 'dockerVersion')}` });
  return events;
}
