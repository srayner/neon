-- Resource alerts R1 to R3 (docs/alerts.md section 7.2): each server's
-- thresholds, 90% by default. Null turns that alert off for the server.
ALTER TABLE "server" ADD COLUMN     "cpu_threshold_percent" INTEGER DEFAULT 90,
ADD COLUMN     "disk_threshold_percent" INTEGER DEFAULT 90,
ADD COLUMN     "memory_threshold_percent" INTEGER DEFAULT 90;
