-- Vault recovery key (zero-knowledge, like the vault key itself).
--
-- At setup (or later, from Profile) the client generates a random recovery
-- key it shows the user once. From it, PBKDF2 derives two independent
-- 256-bit values on the device:
--   * a wrapping key -- the vault key encrypted with it (AES-GCM) is stored
--     here as wrRecoveryWrappedKey. Only the recovery key can open it.
--   * an auth value -- only its SHA-256 is stored, as wrRecoveryAuthHash. The
--     client sends the auth value to POST /vault/key/recovery/complete to
--     prove it holds the recovery key, without the server ever learning the
--     wrapping key.
-- wrRecoverySalt is the PBKDF2 salt for both. All NULL = no recovery key.
--
-- Run this before deploying the code that reads these columns
-- (repository/TableClientVaultKey.js selects them on every key lookup).
ALTER TABLE "tblClientVaultKey"
  ADD COLUMN IF NOT EXISTS "wrRecoveryWrappedKey" text,
  ADD COLUMN IF NOT EXISTS "wrRecoverySalt" character varying(200),
  ADD COLUMN IF NOT EXISTS "wrRecoveryAuthHash" character varying(128),
  ADD COLUMN IF NOT EXISTS "wrRecoverySetAt" timestamp with time zone;

ALTER TABLE "tblDeletedClientVaultKeys"
  ADD COLUMN IF NOT EXISTS "wrRecoveryWrappedKey" text,
  ADD COLUMN IF NOT EXISTS "wrRecoverySalt" character varying(200),
  ADD COLUMN IF NOT EXISTS "wrRecoveryAuthHash" character varying(128),
  ADD COLUMN IF NOT EXISTS "wrRecoverySetAt" timestamp with time zone;
