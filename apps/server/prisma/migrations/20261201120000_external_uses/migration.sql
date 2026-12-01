CREATE TABLE "ExternalUse" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "consumer" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "projectTitle" TEXT NOT NULL,
    "projectUrl" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "fileId" TEXT,
    "visualTrackId" TEXT,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ExternalUse_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ExternalUse_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ExternalUse_ownerId_itemId_idx" ON "ExternalUse"("ownerId", "itemId");
CREATE INDEX "ExternalUse_ownerId_fileId_idx" ON "ExternalUse"("ownerId", "fileId");
CREATE INDEX "ExternalUse_ownerId_visualTrackId_idx" ON "ExternalUse"("ownerId", "visualTrackId");
CREATE INDEX "ExternalUse_ownerId_consumer_projectId_idx" ON "ExternalUse"("ownerId", "consumer", "projectId");
