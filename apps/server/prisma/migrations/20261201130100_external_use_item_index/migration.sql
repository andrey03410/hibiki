-- Item deletion cascades by itemId alone.
CREATE INDEX "ExternalUse_itemId_idx" ON "ExternalUse"("itemId");
