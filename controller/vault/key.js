const { ERROR_CODES, error, success } = require("../../utilities/index");
const { errorLogger } = require("../../utilities/logger");
const {
  getKeyParamsService,
  setupKeyService,
  migrateKeyService,
  recoverKeyService,
  rotateKeyService,
  setRecoveryKeyService,
  getRecoveryParamsService,
  recoverWithKeyService,
  resetVaultService,
} = require("../../services/vaultKey");

const commonPath = "controller/vault/key";

// Recovery/reset errors that the client handles specially keep their own
// code (e.g. DRIVE_NOT_CONNECTED -> "reconnect Drive", REVISION_CONFLICT ->
// "try again"); everything else is a plain INVALID_INPUT message.
const PASSTHROUGH_ERROR_CODES = new Set(["DRIVE_NOT_CONNECTED", "DRIVE_REAUTH_REQUIRED", "REVISION_CONFLICT"]);

const makeHandler = (service, name) => async (request, reply, fastify) => {
  try {
    const result = await service(request, fastify);
    reply.status(200).send(success(result, 200));
  } catch (err) {
    // Body left out on purpose: it holds the account password (reset), the
    // recovery proof and whole vault files -- none of which belongs in
    // tblErrorLogs.
    const requestWithoutBody = { hostname: request.hostname, ip: request.ip, originalUrl: request.originalUrl };
    errorLogger(fastify, err.message, `${commonPath}/${name}`, requestWithoutBody);
    const code = PASSTHROUGH_ERROR_CODES.has(err.code) ? err.code : ERROR_CODES.INVALID_INPUT;
    reply.status(200).send(error(err.message, code, 200));
  }
};

const setRecoveryKey = makeHandler(setRecoveryKeyService, "setRecoveryKey");
const getRecoveryParams = makeHandler(getRecoveryParamsService, "getRecoveryParams");
const recoverWithKey = makeHandler(recoverWithKeyService, "recoverWithKey");
const resetVault = makeHandler(resetVaultService, "resetVault");

const getKeyParams = async (request, reply, fastify) => {
  try {
    const result = await getKeyParamsService(request, fastify);
    reply.status(200).send(success(result, 200));
  } catch (err) {
    errorLogger(fastify, err.message, commonPath + "/getKeyParams", request);
    reply.status(200).send(error(err.message, ERROR_CODES.SERVER_ERROR, 200));
  }
};

const migrateKey = async (request, reply, fastify) => {
  try {
    const result = await migrateKeyService(request, fastify);
    reply.status(200).send(success(result, 200));
  } catch (err) {
    errorLogger(fastify, err.message, commonPath + "/migrateKey", request);
    reply.status(200).send(error(err.message, ERROR_CODES.INVALID_INPUT, 200));
  }
};

const setupKey = async (request, reply, fastify) => {
  try {
    const result = await setupKeyService(request, fastify);
    reply.status(200).send(success(result, 200));
  } catch (err) {
    errorLogger(fastify, err.message, commonPath + "/setupKey", request);
    reply.status(200).send(error(err.message, ERROR_CODES.INVALID_INPUT, 200));
  }
};

const recoverKey = async (request, reply, fastify) => {
  try {
    const result = await recoverKeyService(request, fastify);
    reply.status(200).send(success(result, 200));
  } catch (err) {
    errorLogger(fastify, err.message, commonPath + "/recoverKey", request);
    reply.status(200).send(error(err.message, ERROR_CODES.SERVER_ERROR, 200));
  }
};

const rotateKey = async (request, reply, fastify) => {
  try {
    const result = await rotateKeyService(request, fastify);
    reply.status(200).send(success(result, 200));
  } catch (err) {
    errorLogger(fastify, err.message, commonPath + "/rotateKey", request);
    reply.status(200).send(error(err.message, ERROR_CODES.INVALID_INPUT, 200));
  }
};

module.exports = {
  getKeyParams,
  setupKey,
  migrateKey,
  recoverKey,
  rotateKey,
  setRecoveryKey,
  getRecoveryParams,
  recoverWithKey,
  resetVault,
};
