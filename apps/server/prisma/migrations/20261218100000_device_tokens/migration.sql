-- Feature 34: tokens of the Ougi mobile app ("device") live next to MCP agent tokens.
ALTER TABLE "ApiToken" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE "ApiToken" ADD COLUMN "lastUsedAt" DATETIME;
