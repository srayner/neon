-- AlterTable
ALTER TABLE "server" ADD COLUMN     "containers_seen_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "service_state" (
    "id" SERIAL NOT NULL,
    "server_id" INTEGER NOT NULL,
    "subject_key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "container_id" TEXT NOT NULL,
    "status" "ContainerStatus" NOT NULL,
    "health" TEXT,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "restart_count" INTEGER NOT NULL,
    "running_version" TEXT,
    "crash_times" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_state_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "service_state_server_id_subject_key_key" ON "service_state"("server_id", "subject_key");

-- AddForeignKey
ALTER TABLE "service_state" ADD CONSTRAINT "service_state_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
