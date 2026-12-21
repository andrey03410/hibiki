-- Feature 35: the Ougi app signs in through Kaname; device tokens of feature 34 are revoked.
-- The columns "kind" and "lastUsedAt" stay for one release: the previous image still reads them,
-- so a rollback keeps agent tokens working. A later task drops them.
DELETE FROM "ApiToken" WHERE "kind" = 'device';
