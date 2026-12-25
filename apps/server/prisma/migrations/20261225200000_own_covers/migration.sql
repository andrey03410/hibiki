-- Own covers of records and playlists. The id is a content hash, so one picture is stored once per owner.
CREATE TABLE "Cover" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "ownerId" TEXT NOT NULL,
  "size" INTEGER NOT NULL,
  "image" BLOB NOT NULL,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Cover_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "Cover_ownerId_size_idx" ON "Cover"("ownerId", "size");
ALTER TABLE "Item" ADD COLUMN "coverId" TEXT REFERENCES "Cover" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Playlist" ADD COLUMN "coverId" TEXT REFERENCES "Cover" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "Item_coverId_idx" ON "Item"("coverId");
CREATE INDEX "Playlist_coverId_idx" ON "Playlist"("coverId");

-- A picture lives while a record or a playlist shows it.
CREATE TRIGGER "cover_unused_Item_update" AFTER UPDATE OF "coverId" ON "Item"
WHEN OLD."coverId" IS NOT NULL AND NEW."coverId" IS NOT OLD."coverId" BEGIN
  DELETE FROM "Cover" WHERE "id" = OLD."coverId"
    AND NOT EXISTS (SELECT 1 FROM "Item" WHERE "coverId" = OLD."coverId")
    AND NOT EXISTS (SELECT 1 FROM "Playlist" WHERE "coverId" = OLD."coverId");
END;
CREATE TRIGGER "cover_unused_Item_delete" AFTER DELETE ON "Item" WHEN OLD."coverId" IS NOT NULL BEGIN
  DELETE FROM "Cover" WHERE "id" = OLD."coverId"
    AND NOT EXISTS (SELECT 1 FROM "Item" WHERE "coverId" = OLD."coverId")
    AND NOT EXISTS (SELECT 1 FROM "Playlist" WHERE "coverId" = OLD."coverId");
END;
CREATE TRIGGER "cover_unused_Playlist_update" AFTER UPDATE OF "coverId" ON "Playlist"
WHEN OLD."coverId" IS NOT NULL AND NEW."coverId" IS NOT OLD."coverId" BEGIN
  DELETE FROM "Cover" WHERE "id" = OLD."coverId"
    AND NOT EXISTS (SELECT 1 FROM "Item" WHERE "coverId" = OLD."coverId")
    AND NOT EXISTS (SELECT 1 FROM "Playlist" WHERE "coverId" = OLD."coverId");
END;
CREATE TRIGGER "cover_unused_Playlist_delete" AFTER DELETE ON "Playlist" WHEN OLD."coverId" IS NOT NULL BEGIN
  DELETE FROM "Cover" WHERE "id" = OLD."coverId"
    AND NOT EXISTS (SELECT 1 FROM "Item" WHERE "coverId" = OLD."coverId")
    AND NOT EXISTS (SELECT 1 FROM "Playlist" WHERE "coverId" = OLD."coverId");
END;
