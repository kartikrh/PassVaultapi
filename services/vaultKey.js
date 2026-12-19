const crypto = require("crypto");
const bcrypt = require("bcrypt");
const {
  findActiveVaultKeyByClientIdQuery,
  insertVaultKeyQuery,
  deactivateVaultKeyQuery,
  completeVaultKeyMigrationQuery,
  setVaultKeyRecoveryQuery,
  markVaultKeyRecoveredQuery,
} = require("../repository/TableClientVaultKey");
const {
  countAllActiveEntriesQuery,
  softDeleteAllEntriesByClientQuery,
} = require("../repository/TableClientVaultEntries");
const { insertClientActivityLogQuery } = require("../repository/TableClientActivityLog");
const { findClientByIdQuery, getClientAuthByEmailQuery } = require("../repository/TableClient");
const { unwrapVaultKey } = require("../utilities/vaultCrypto");
const { VaultActivityCodes, VaultFileKind } = require("../utilities/vaultConstants");
const {
  findVaultFile,
  getVaultFileContent,
  createVaultFile,
  updateVaultFile,
  deleteVaultFile,
} = require("../utilities/googleDrive");
const { errorLogger } = require("../utilities/logger");
const { verifyOwnTotpCode } = require("./vaultAuth");
const { getDriveAccessTokenForClient } = require("./vaultData");

// Zero-knowledge model (sql/vault/020_zero_knowledge_vault_key.sql): the
// server never receives or stores the vault key. Clients derive it from the
// vault password + kdfSalt (PBKDF2) on every unlock and verify it locally
// against keyCheck -- an AES-GCM ciphertext of a fixed marker, encrypted with
// the vault key -- so a wrong password is caught before decrypting the vault.
// Forgetting the vault password therefore means the vault can't be opened;
// there is deliberately no server-side recovery.

const MAX_KEY_CHECK_LENGTH = 512;
const MAX_KDF_SALT_LENGTH = 200; // tblClientVaultKey.wrKdfSalt varchar(200)

const requireKeyMaterial = (body) => {
  const { kdfSalt, keyCheck } = body || {};
  if (typeof kdfSalt !== "string" || !kdfSalt || kdfSalt.length > MAX_KDF_SALT_LENGTH) {
    throw new Error("kdfSalt is required");
  }
  if (typeof keyCheck !== "string" || !keyCheck || keyCheck.length > MAX_KEY_CHECK_LENGTH) {
    throw new Error("keyCheck is required");
  }
  return { kdfSalt, keyCheck };
};

// Recovery key material (sql/vault/021_vault_recovery_key.sql). The client
// derives a wrapping key and an auth value from the recovery key; we get the
// wrapped vault key, the salt, and the auth value -- of which only a SHA-256
// is kept. None of it lets the server open the vault.
const MAX_RECOVERY_WRAPPED_LENGTH = 512;
const MAX_RECOVERY_AUTH_LENGTH = 128;

const hashRecoveryAuth = (recoveryAuth) => crypto.createHash("sha256").update(recoveryAuth, "utf8").digest("hex");

const parseRecoveryMaterial = (recovery, { required }) => {
  if (recovery == null) {
    if (required) throw new Error("recovery is required");
    return null;
  }
  const { wrappedKey, salt, auth } = recovery;
  if (typeof wrappedKey !== "string" || !wrappedKey || wrappedKey.length > MAX_RECOVERY_WRAPPED_LENGTH) {
    throw new Error("recovery.wrappedKey is required");
  }
  if (typeof salt !== "string" || !salt || salt.length > MAX_KDF_SALT_LENGTH) {
    throw new Error("recovery.salt is required");
  }
  if (typeof auth !== "string" || auth.length < 32 || auth.length > MAX_RECOVERY_AUTH_LENGTH) {
    throw new Error("recovery.auth is required");
  }
  return { wrappedKey, salt, authHash: hashRecoveryAuth(auth) };
};

const recoveryAuthMatches = (storedHash, submittedAuth) => {
  if (!storedHash || typeof submittedAuth !== "string" || !submittedAuth) return false;
  const stored = Buffer.from(storedHash, "hex");
  const submitted = Buffer.from(hashRecoveryAuth(submittedAuth), "hex");
  return stored.length === submitted.length && crypto.timingSafeEqual(stored, submitted);
};

const makeCodedError = (message, code) => {
  const err = new Error(message);
  err.code = code;
  return err;
};

// Drive access for recovery/reset. Null when Drive was never connected (or
// the grant died and was dropped) -- callers decide whether that's fine.
const tryGetDriveAccessToken = async (request, fastify) => {
  try {
    return await getDriveAccessTokenForClient(request, fastify);
  } catch (err) {
    if (err.code === "DRIVE_NOT_CONNECTED" || err.code === "DRIVE_REAUTH_REQUIRED") return null;
    throw err;
  }
};

// Without Drive access we can't touch the vault files. That's only safe when
// the ledger says there's nothing in them.
const requireDriveUnlessVaultEmpty = async (accessToken, clientId, fastify) => {
  if (accessToken) return;
  const activeEntries = await countAllActiveEntriesQuery(clientId, fastify);
  if (activeEntries > 0) {
    throw makeCodedError(
      "Reconnect Google Drive first (Profile > Google Drive) -- your vault files live there and must be updated too",
      "DRIVE_NOT_CONNECTED"
    );
  }
};

const logKeyActivity = (activityType, keyId, request, fastify) =>
  insertClientActivityLogQuery(
    {
      activityType,
      refId: String(keyId),
      ipAddress: request.ip,
      clientId: request.clientTokenInfo.WrClientId,
    },
    fastify
  );

// POST /vault/key/params -- everything a client needs to derive + verify its
// key, none of which lets the server (or a stolen session) decrypt anything.
// needsMigration: this client still has a legacy escrowed key and must
// confirm its vault password via /migrate on this unlock.
const getKeyParamsService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const activeKey = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  if (!activeKey) {
    return { exists: false };
  }
  return {
    exists: true,
    kdfSalt: activeKey.kdfSalt,
    keyCheck: activeKey.keyCheck || null,
    keyVersion: activeKey.keyVersion,
    needsMigration: !activeKey.keyCheck && !!activeKey.wrappedKey,
    hasRecoveryKey: !!activeKey.recoveryWrappedKey,
    recoverySetAt: activeKey.recoverySetAt || null,
  };
};

// POST /vault/key/setup -- first-time setup. Only the salt and key check are
// sent; the key itself never leaves the device.
const setupKeyService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const { kdfSalt, keyCheck } = requireKeyMaterial(request.body);
  // Optional so older app versions (no recovery key UI) can still set up.
  const recovery = parseRecoveryMaterial(request.body?.recovery, { required: false });

  const existing = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  if (existing) {
    throw new Error("A vault key is already set up for this account");
  }

  const key = await insertVaultKeyQuery({ clientId: WrClientId, keyCheck, kdfSalt, keyVersion: 1, recovery }, fastify);
  await logKeyActivity(VaultActivityCodes.VAULT_KEY_SET_UP, key.keyId, request, fastify);
  if (recovery) {
    await logKeyActivity(VaultActivityCodes.VAULT_RECOVERY_KEY_SET, key.keyId, request, fastify);
  }

  return { keyVersion: key.keyVersion, hasRecoveryKey: !!recovery };
};

// POST /vault/key/recovery/set -- create or replace the recovery key while
// the vault is unlocked on this device. Needs a fresh 2FA code (when 2FA is
// on): the server can't check that the wrapped key really holds the vault
// key, so a stolen session could otherwise swap in a useless recovery key.
const setRecoveryKeyService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const recovery = parseRecoveryMaterial(request.body?.recovery, { required: true });

  const client = await findClientByIdQuery(WrClientId, fastify);
  if (!client || !client.isActive) {
    throw new Error("Account not found");
  }
  await verifyOwnTotpCode(client, request.body?.code, fastify);

  const activeKey = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  if (!activeKey || !activeKey.keyCheck) {
    throw new Error("Set up and unlock your vault before creating a recovery key");
  }

  await setVaultKeyRecoveryQuery(activeKey.keyId, recovery, fastify);
  await logKeyActivity(VaultActivityCodes.VAULT_RECOVERY_KEY_SET, activeKey.keyId, request, fastify);

  return { hasRecoveryKey: true };
};

// POST /vault/key/recovery/params -- the wrapped vault key + salt, so the
// device can try the recovery key the user typed. Useless without the
// recovery key itself (~160 random bits), but still rate limited.
const getRecoveryParamsService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const activeKey = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  if (!activeKey || !activeKey.recoveryWrappedKey) {
    throw new Error("No recovery key was created for this vault");
  }
  return {
    recoveryWrappedKey: activeKey.recoveryWrappedKey,
    recoverySalt: activeKey.recoverySalt,
    kdfSalt: activeKey.kdfSalt,
    keyCheck: activeKey.keyCheck,
  };
};

const MAX_VAULT_BLOB_LENGTH = 20 * 1024 * 1024;

// Writes the re-encrypted vault files. If one write fails after another
// succeeded, puts the earlier file(s) back so the vault is never left half
// on the old key and half on the new one.
const writeReencryptedVaultFiles = async (accessToken, plan, fastify, request) => {
  const written = [];
  try {
    for (const item of plan) {
      if (item.existingFile) {
        await updateVaultFile(accessToken, item.existingFile.id, item.newBlob);
      } else {
        await createVaultFile(accessToken, item.newBlob, item.kind);
      }
      written.push(item);
    }
  } catch (err) {
    for (const item of written) {
      try {
        if (item.existingFile) {
          await updateVaultFile(accessToken, item.existingFile.id, item.oldBlob);
        } else {
          const created = await findVaultFile(accessToken, item.kind);
          if (created) await deleteVaultFile(accessToken, created.id);
        }
      } catch (rollbackErr) {
        errorLogger(fastify, rollbackErr.message, "writeReencryptedVaultFiles rollback -> services/vaultKey.js", request);
      }
    }
    throw err;
  }
};

// POST /vault/key/recovery/complete -- forgotten vault password, recovery
// key in hand. The device has already: opened the wrapped vault key with the
// recovery key, decrypted both Drive files, re-encrypted them with a key
// from the NEW vault password, and made a fresh recovery key (the old one
// was just used, and it wraps the old vault key). Here we:
//   1. check the recovery auth value -- proof of the recovery key,
//   2. check no one changed the vault files since the device read them,
//   3. write the re-encrypted files to Drive,
//   4. swap in the new salt, key check and recovery key in one transaction.
// Re-encrypting (rather than re-wrapping one data key) keeps the vault key
// equal to PBKDF2(vault password), which the mobile app relies on.
const recoverWithKeyService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const body = request.body || {};
  const { kdfSalt, keyCheck } = requireKeyMaterial(body);
  const recovery = parseRecoveryMaterial(body.recovery, { required: true });
  const blobs = body.blobs || {};
  const expectedRevisionIds = body.expectedRevisionIds || {};

  const activeKey = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  if (!activeKey || !activeKey.recoveryAuthHash) {
    throw new Error("No recovery key was created for this vault");
  }
  if (!recoveryAuthMatches(activeKey.recoveryAuthHash, body.recoveryAuth)) {
    throw new Error("Incorrect recovery key");
  }

  for (const kind of Object.keys(blobs)) {
    if (!Object.values(VaultFileKind).includes(kind)) {
      throw new Error(`Unknown vault file: ${kind}`);
    }
    if (typeof blobs[kind] !== "string" || !blobs[kind] || blobs[kind].length > MAX_VAULT_BLOB_LENGTH) {
      throw new Error(`blobs.${kind} is invalid`);
    }
  }

  const accessToken = await tryGetDriveAccessToken(request, fastify);
  await requireDriveUnlessVaultEmpty(accessToken, WrClientId, fastify);

  const plan = [];
  if (accessToken) {
    for (const kind of Object.values(VaultFileKind)) {
      const existingFile = await findVaultFile(accessToken, kind);
      const newBlob = blobs[kind];
      if (existingFile && !newBlob) {
        // Leaving this file on the old key would make it unreadable forever.
        throw makeCodedError("Your vault changed while recovering -- please try again", "REVISION_CONFLICT");
      }
      if (existingFile && existingFile.headRevisionId !== expectedRevisionIds[kind]) {
        throw makeCodedError("Your vault changed while recovering -- please try again", "REVISION_CONFLICT");
      }
      if (!newBlob) continue;
      const oldBlob = existingFile ? await getVaultFileContent(accessToken, existingFile.id) : null;
      plan.push({ kind, existingFile, newBlob, oldBlob });
    }
    await writeReencryptedVaultFiles(accessToken, plan, fastify, request);
  }

  const key = await fastify.db.transaction(async (transaction) => {
    await markVaultKeyRecoveredQuery(activeKey.keyId, fastify, transaction);
    await deactivateVaultKeyQuery(activeKey.keyId, fastify, transaction);
    return insertVaultKeyQuery(
      { clientId: WrClientId, keyCheck, kdfSalt, keyVersion: (activeKey.keyVersion || 0) + 1, recovery },
      fastify,
      transaction
    );
  });

  await logKeyActivity(VaultActivityCodes.VAULT_KEY_RECOVERED, key.keyId, request, fastify);

  return { keyVersion: key.keyVersion, hasRecoveryKey: true };
};

const RESET_CONFIRMATION = "RESET";

// POST /vault/key/reset -- forgotten vault password and no recovery key:
// erase the vault and start over. Deletes both Drive files, retires the key
// (the client then sees exists: false and sets up a new vault password) and
// frees the plan quota the old entries held. Cannot be undone, so it needs:
//   * the typed confirmation "RESET",
//   * a fresh 2FA code when 2FA is on, otherwise the account password when
//     the account has one -- so a stolen session alone can't wipe a vault.
const resetVaultService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const { code, password, confirmation } = request.body || {};

  if (confirmation !== RESET_CONFIRMATION) {
    throw new Error(`Type ${RESET_CONFIRMATION} to confirm`);
  }

  const client = await findClientByIdQuery(WrClientId, fastify);
  if (!client || !client.isActive) {
    throw new Error("Account not found");
  }
  if (client.otpEnabled) {
    await verifyOwnTotpCode(client, code, fastify);
  } else if (client.hasPassword) {
    if (typeof password !== "string" || !password) {
      throw new Error("Enter your account password to confirm");
    }
    const auth = await getClientAuthByEmailQuery(client.email, fastify);
    if (!auth?.passwordHash || !(await bcrypt.compare(password, auth.passwordHash))) {
      throw new Error("Account password is incorrect");
    }
  }

  const activeKey = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  if (!activeKey) {
    throw new Error("There is no vault to reset");
  }

  const accessToken = await tryGetDriveAccessToken(request, fastify);
  await requireDriveUnlessVaultEmpty(accessToken, WrClientId, fastify);

  if (accessToken) {
    for (const kind of Object.values(VaultFileKind)) {
      const file = await findVaultFile(accessToken, kind);
      if (file) await deleteVaultFile(accessToken, file.id);
    }
  }

  await fastify.db.transaction(async (transaction) => {
    await deactivateVaultKeyQuery(activeKey.keyId, fastify, transaction);
    await softDeleteAllEntriesByClientQuery(WrClientId, fastify, transaction);
  });

  await logKeyActivity(VaultActivityCodes.VAULT_RESET, activeKey.keyId, request, fastify);

  return { reset: true };
};

// POST /vault/key/migrate -- one-time move off the legacy escrow. The client
// derives the key from the vault password it just typed (same password + salt
// as at setup, so the same key the server escrowed) and sends it once more
// with its new keyCheck. Matching the escrowed copy proves the password is
// right; the escrowed copy is then deleted, after which the server can no
// longer produce the key.
const migrateKeyService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const { vaultKey } = request.body || {};
  const { keyCheck } = requireKeyMaterial({ kdfSalt: "-", keyCheck: request.body?.keyCheck });
  if (typeof vaultKey !== "string" || !vaultKey) {
    throw new Error("vaultKey is required");
  }

  const activeKey = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  if (!activeKey || !activeKey.wrappedKey) {
    throw new Error("This vault key has already been migrated");
  }

  const escrowed = Buffer.from(unwrapVaultKey(activeKey.wrappedKey), "utf8");
  const submitted = Buffer.from(vaultKey, "utf8");
  const matches = escrowed.length === submitted.length && crypto.timingSafeEqual(escrowed, submitted);
  if (!matches) {
    throw new Error("Incorrect vault password");
  }

  await completeVaultKeyMigrationQuery(activeKey.keyId, keyCheck, fastify);
  await logKeyActivity(VaultActivityCodes.VAULT_KEY_MIGRATED, activeKey.keyId, request, fastify);

  return { keyVersion: activeKey.keyVersion };
};

// POST /vault/key/recover -- removed with the escrow. Kept as a route only so
// outdated app versions get an actionable message instead of a 404.
const recoverKeyService = async () => {
  throw new Error("This app version is out of date -- please update PassVault to unlock your vault");
};

// POST /vault/key/rotate -- vault password change. The client re-encrypts its
// Drive vault with the new key first, then registers the new salt + key
// check here. Requires a fresh 2FA code: the server can't verify the old
// vault password, and a stolen session replacing the key check would lock
// the real owner out of their vault.
const rotateKeyService = async (request, fastify) => {
  const { WrClientId } = request.clientTokenInfo;
  const { kdfSalt, keyCheck } = requireKeyMaterial(request.body);

  const client = await findClientByIdQuery(WrClientId, fastify);
  if (!client || !client.isActive) {
    throw new Error("Account not found");
  }
  await verifyOwnTotpCode(client, request.body?.code, fastify);

  const existing = await findActiveVaultKeyByClientIdQuery(WrClientId, fastify);
  const nextVersion = (existing?.keyVersion || 0) + 1;

  // One transaction: if the insert fails, the old key stays active instead
  // of leaving the client with no usable key check (and a locked vault).
  const key = await fastify.db.transaction(async (transaction) => {
    if (existing) {
      await deactivateVaultKeyQuery(existing.keyId, fastify, transaction);
    }
    return insertVaultKeyQuery(
      { clientId: WrClientId, keyCheck, kdfSalt, keyVersion: nextVersion },
      fastify,
      transaction
    );
  });

  await logKeyActivity(VaultActivityCodes.VAULT_KEY_ROTATED, key.keyId, request, fastify);

  return { keyVersion: key.keyVersion };
};

module.exports = {
  getKeyParamsService,
  setupKeyService,
  migrateKeyService,
  recoverKeyService,
  rotateKeyService,
  setRecoveryKeyService,
  getRecoveryParamsService,
  recoverWithKeyService,
  resetVaultService,
};
