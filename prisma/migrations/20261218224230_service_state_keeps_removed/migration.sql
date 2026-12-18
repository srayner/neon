-- A removed service keeps its row, with no container, so Neon still knows it
-- if it comes back (docs/alerts.md section 6, C5 to C7).
ALTER TABLE "service_state" ALTER COLUMN "container_id" DROP NOT NULL;
