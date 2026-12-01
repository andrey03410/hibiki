-- Marks of connected services change site rows without changing the library itself.
ALTER TABLE "User" ADD COLUMN "usageRevision" INTEGER NOT NULL DEFAULT 0;
