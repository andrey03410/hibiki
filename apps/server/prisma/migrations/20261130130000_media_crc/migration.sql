ALTER TABLE "MediaFile" ADD COLUMN "crc32" INTEGER;
CREATE INDEX "MediaFile_hash_bytes_idx" ON "MediaFile" ("hash", "bytes");
