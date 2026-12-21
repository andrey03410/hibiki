-- Feature 35: the Ougi app signs in through Kaname; device tokens of feature 34 are revoked.
DELETE FROM "ApiToken" WHERE "kind" = 'device';
ALTER TABLE "ApiToken" DROP COLUMN "kind";
ALTER TABLE "ApiToken" DROP COLUMN "lastUsedAt";
