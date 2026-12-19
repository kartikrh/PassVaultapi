// Opaque per-entry ledger backing quota enforcement (see technical spec section 2,
// "why a ledger table, not just a counter"). Wiring this into /vault/data PUT is
// Phase 02 (Drive integration); these queries are ready for that phase to consume.
const { errorLogger } = require("../utilities/logger");

const countActiveEntriesByTypeQuery = async (clientId, entryType, fastify) => {
  try {
    const result = await fastify.db.query(
      `SELECT COUNT(*)::int as "count" FROM "tblClientVaultEntries"
       WHERE "wrClientId" = $1 AND "wrEntryType" = $2 AND "wrIsDeleted" = false`,
      { type: fastify.db.QueryTypes.SELECT, bind: [clientId, entryType] }
    );
    return result[0]?.count || 0;
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/countActiveEntriesByTypeQuery");
    throw new Error(err.message);
  }
};

const isActiveEntryQuery = async (entryId, clientId, fastify) => {
  try {
    const result = await fastify.db.query(
      `SELECT 1 FROM "tblClientVaultEntries"
       WHERE "wrEntryId" = $1 AND "wrClientId" = $2 AND "wrIsDeleted" = false`,
      { type: fastify.db.QueryTypes.SELECT, bind: [entryId, clientId] }
    );
    return result.length > 0;
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/isActiveEntryQuery");
    throw new Error(err.message);
  }
};

const upsertEntryQuery = async (data, fastify) => {
  try {
    const result = await fastify.db.query(
      `INSERT INTO "tblClientVaultEntries" ("wrEntryId", "wrClientId", "wrEntryType")
       VALUES ($1, $2, $3)
       ON CONFLICT ("wrEntryId") DO UPDATE SET "wrUpdatedAt" = now()
       RETURNING "wrEntryId" as "entryId", "wrClientId" as "clientId", "wrEntryType" as "entryType"`,
      {
        type: fastify.db.QueryTypes.INSERT,
        bind: [data.entryId, data.clientId, data.entryType],
      }
    );
    return result[0][0];
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/upsertEntryQuery");
    throw new Error(err.message);
  }
};

const softDeleteEntryQuery = async (entryId, clientId, fastify) => {
  try {
    return await fastify.db.query(
      `UPDATE "tblClientVaultEntries" SET "wrIsDeleted" = true, "wrUpdatedAt" = now()
       WHERE "wrEntryId" = $1 AND "wrClientId" = $2`,
      { type: fastify.db.QueryTypes.UPDATE, bind: [entryId, clientId] }
    );
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/softDeleteEntryQuery");
    throw new Error(err.message);
  }
};

// Full ledger for one client, including soft-deleted rows -- used only to
// build the Delete Account archive snapshot (see
// services/vaultAccountLifecycle.js), where the point is a complete record
// of what existed, not just what's currently active.
const listEntriesByClientQuery = async (clientId, fastify) => {
  try {
    return await fastify.db.query(
      `SELECT "wrEntryId" as "entryId", "wrEntryType" as "entryType", "wrIsDeleted" as "isDeleted",
              "wrCreatedAt" as "createdAt", "wrUpdatedAt" as "updatedAt"
       FROM "tblClientVaultEntries" WHERE "wrClientId" = $1`,
      { type: fastify.db.QueryTypes.SELECT, bind: [clientId] }
    );
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/listEntriesByClientQuery");
    throw new Error(err.message);
  }
};

// Delete Account only -- moves every row for this client into
// tblDeletedClientVaultEntries (sql/vault/009_deleted_client_archive_tables.sql)
// in one atomic statement (a DELETE...RETURNING feeding an INSERT...SELECT,
// not a separate archive-then-delete round trip), then removes them from the
// live table -- same net effect as the old plain hard delete, but the rows
// land in a real archive table instead of only the JSONB snapshot on
// tblDeletedClients. Called before hardDeleteClientQuery (FK:
// tblClientVaultEntries.wrClientId -> tblClient, no ON DELETE CASCADE).
const moveEntriesToArchiveByClientQuery = async (clientId, deletedClientId, fastify) => {
  try {
    return await fastify.db.query(
      `WITH moved AS (
        DELETE FROM "tblClientVaultEntries" WHERE "wrClientId" = $1 RETURNING *
      )
      INSERT INTO "tblDeletedClientVaultEntries" (
        "wrEntryId", "wrClientId", "wrEntryType", "wrIsDeleted", "wrCreatedAt", "wrUpdatedAt", "wrDeletedClientId"
      )
      SELECT "wrEntryId", "wrClientId", "wrEntryType", "wrIsDeleted", "wrCreatedAt", "wrUpdatedAt", $2
      FROM moved`,
      { type: fastify.db.QueryTypes.INSERT, bind: [clientId, deletedClientId] }
    );
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/moveEntriesToArchiveByClientQuery");
    throw new Error(err.message);
  }
};

const countAllActiveEntriesQuery = async (clientId, fastify) => {
  try {
    const result = await fastify.db.query(
      `SELECT COUNT(*)::int as "count" FROM "tblClientVaultEntries"
       WHERE "wrClientId" = $1 AND "wrIsDeleted" = false`,
      { type: fastify.db.QueryTypes.SELECT, bind: [clientId] }
    );
    return result[0]?.count || 0;
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/countAllActiveEntriesQuery");
    throw new Error(err.message);
  }
};

// Reset Vault (services/vaultKey.js resetVaultService): every entry is gone
// with the Drive files, so free the plan quota they held.
const softDeleteAllEntriesByClientQuery = async (clientId, fastify, transaction) => {
  try {
    return await fastify.db.query(
      `UPDATE "tblClientVaultEntries" SET "wrIsDeleted" = true, "wrUpdatedAt" = now()
       WHERE "wrClientId" = $1 AND "wrIsDeleted" = false`,
      { type: fastify.db.QueryTypes.UPDATE, bind: [clientId], transaction }
    );
  } catch (err) {
    errorLogger(fastify, err.message, "DB ERROR --> repository/TableClientVaultEntries/softDeleteAllEntriesByClientQuery");
    throw new Error(err.message);
  }
};

module.exports = {
  countAllActiveEntriesQuery,
  softDeleteAllEntriesByClientQuery,
  isActiveEntryQuery,
  countActiveEntriesByTypeQuery,
  upsertEntryQuery,
  softDeleteEntryQuery,
  listEntriesByClientQuery,
  moveEntriesToArchiveByClientQuery,
};
