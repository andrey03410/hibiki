ALTER TABLE "Job" ADD COLUMN "batchId" TEXT;
CREATE INDEX "Job_ownerId_batchId_idx" ON "Job" ("ownerId", "batchId");

CREATE TABLE "AgentCallDay" (
    "ownerId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "errors" INTEGER NOT NULL DEFAULT 0,
    "totalMs" INTEGER NOT NULL DEFAULT 0,
    "maxMs" INTEGER NOT NULL DEFAULT 0,
    "items" INTEGER NOT NULL DEFAULT 0,
    "maxItems" INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY ("ownerId", "day", "tool"),
    CONSTRAINT "AgentCallDay_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
