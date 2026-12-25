-- Prepared FLAC headers with seek tables. Derived data: the worker rebuilds missing rows.
CREATE TABLE "AudioIndex" (
    "fileId" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "fileBytes" BIGINT NOT NULL,
    "audioStart" BIGINT NOT NULL,
    "header" BLOB NOT NULL,
    CONSTRAINT "AudioIndex_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "MediaFile" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AudioIndex_ownerId_idx" ON "AudioIndex"("ownerId");

ALTER TABLE "ListeningAttempt" ADD COLUMN "seekMs" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ListeningAttempt" ADD COLUMN "retries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ListeningAttempt" ADD COLUMN "format" TEXT;
ALTER TABLE "ListeningAttempt" ADD COLUMN "previousFormat" TEXT;
