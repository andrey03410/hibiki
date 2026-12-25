-- A clip of a received record may take its sound from the author's file (feature 38):
-- soundSourceId becomes optional. SQLite needs a rebuild; nothing references this table.
CREATE TABLE "new_ItemVisual" (
  "itemId" TEXT PRIMARY KEY NOT NULL REFERENCES "Item"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "soundSourceId" TEXT REFERENCES "Source"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "soundFileId" TEXT REFERENCES "MediaFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "visualTrackId" TEXT NOT NULL REFERENCES "VisualTrack"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_ItemVisual" ("itemId", "soundSourceId", "soundFileId", "visualTrackId")
SELECT "itemId", "soundSourceId", "soundFileId", "visualTrackId" FROM "ItemVisual";
DROP TABLE "ItemVisual";
ALTER TABLE "new_ItemVisual" RENAME TO "ItemVisual";
CREATE INDEX "ItemVisual_visualTrackId_idx" ON "ItemVisual"("visualTrackId");
CREATE INDEX "ItemVisual_soundFileId_idx" ON "ItemVisual"("soundFileId");
