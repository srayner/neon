-- Host alerts H1 to H6 (docs/alerts.md section 6).

-- H1: Neon records when each heartbeat arrives. Whether a server is offline
-- is worked out from it (lib/alerts/offline.ts), so the stored status, which
-- only ever said "online", goes.
ALTER TABLE "server" DROP COLUMN "status",
ADD COLUMN     "last_heartbeat_at" TIMESTAMP(3);

DROP TYPE "ServerStatus";

-- H3: an agent resends a Docker gap until Neon accepts it. The H3 alert's
-- subject key names the gap, so a resent gap can't make a second H3. This
-- replaces the guard on the activity entries that gaps used to create.
-- Prisma's schema can't express a partial index.
CREATE UNIQUE INDEX "alert_one_h3_per_gap" ON "alert"("server_id", "subject_key") WHERE "code" = 'H3';

DROP INDEX "activity_one_monitoring_gap";
