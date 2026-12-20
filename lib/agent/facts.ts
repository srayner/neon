import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';

// Facts the agent reports about itself (docs/alerts.md section 2). The alert
// rules that act on them are in lib/alerts/host.ts.

/**
 * Stores whether the agent can reach Docker, and returns when the value last
 * changed (null if the server is gone). The changed-at time moves only when
 * the value differs from the stored one, in the same statement, so two
 * heartbeats arriving together cannot both count as the change.
 */
export async function recordDockerReachable(
  serverId: number,
  reachable: boolean,
  at: Date,
  tx: Prisma.TransactionClient = prisma,
): Promise<Date | null> {
  const rows = await tx.$queryRaw<{ docker_reachable_changed_at: Date | null }[]>`
    UPDATE "server"
    SET "docker_reachable" = ${reachable},
        "docker_reachable_changed_at" = CASE
          WHEN "docker_reachable" IS DISTINCT FROM ${reachable} THEN ${at}
          ELSE "docker_reachable_changed_at"
        END
    WHERE "id" = ${serverId}
    RETURNING "docker_reachable_changed_at"`;
  return rows[0]?.docker_reachable_changed_at ?? null;
}
