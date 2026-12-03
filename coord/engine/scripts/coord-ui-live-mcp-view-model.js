'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { meaningful, trimOrNull, statusField, presentReceipt, receiptStatusOrUnknown } = require('./coord-ui-access-core.js');

function loadReceiptStatus(kind, {
  id,
  declaration,
  engine,
  redacted,
  coordDir,
  projectRoot,
  fsImpl = fs,
  pathImpl = path,
}) {
  return receiptStatusOrUnknown(engine, () => {
    let file = engine.latestReceipt(kind, id, { coordDir });
    if (!file && meaningful(declaration.receipt_path)) {
      file = pathImpl.resolve(projectRoot, declaration.receipt_path.trim());
    }
    if (!file || !fsImpl.existsSync(file)) {
      const inline = declaration.receipt;
      if (inline && typeof inline === 'object' && !Array.isArray(inline)) {
        const result = inline.result;
        return {
          state: 'present',
          result: redacted ? null : trimOrNull(result) || 'recorded',
          path: null,
        };
      }
      return { state: 'absent', result: null, path: null };
    }
    const receipt = engine.readReceipt(file, (message) => { throw new Error(message); });
    return presentReceipt(receipt, file, projectRoot, pathImpl, redacted);
  });
}

function receiptStatus(options) {
  return loadReceiptStatus('live-mcp', options);
}

function buildTicketView({
  id,
  status,
  planState,
  declaration,
  lifecycle,
  receipts,
  redacted,
  coordDir,
  projectRoot,
}) {
  const result = lifecycle.buildLiveMcpLifecycle({ planState });
  const linkedDev = declaration.development_ticket ?? declaration.linked_ticket;
  const deployedVerification = declaration.deployed_verification ?? declaration.deploy_receipt;
  return {
    id,
    status: meaningful(status) ? status.trim() : 'unknown',
    adapter: trimOrNull(declaration.adapter),
    operation: meaningful(declaration.operation) && !redacted ? declaration.operation.trim() : null,
    environment: trimOrNull(declaration.environment),
    operationClass: trimOrNull(declaration.operation_class),
    scope: statusField(declaration.scope, redacted),
    approval: statusField(declaration.approval, redacted),
    redaction: statusField(declaration.redaction, redacted),
    cleanup: statusField(declaration.cleanup, redacted),
    promotion: statusField(declaration.promotion, redacted),
    receipt: receiptStatus({ id, declaration, engine: receipts, redacted, coordDir, projectRoot }),
    blockers: Array.isArray(result.issues) ? result.issues : [],
    linkedDevelopmentTicket: trimOrNull(linkedDev),
    deployedVerificationReceipt:
      meaningful(deployedVerification) && !redacted ? deployedVerification.trim() : null,
  };
}

function collectLiveMcpExportTicket({
  id,
  planState,
  declaration,
  lifecycle,
  receipts,
  coordDir,
  projectRoot,
}) {
  const result = lifecycle.buildLiveMcpLifecycle({ planState });
  const r = receiptStatus({
    id,
    declaration,
    engine: receipts,
    redacted: false,
    coordDir,
    projectRoot,
  });
  return {
    id,
    adapter: trimOrNull(declaration.adapter),
    operationClass: trimOrNull(declaration.operation_class),
    environment: trimOrNull(declaration.environment),
    receiptPath: r.path,
    unresolvedBlockers: Array.isArray(result.issues) ? result.issues : [],
  };
}

module.exports = {
  meaningful,
  statusField,
  receiptStatus,
  loadReceiptStatus,
  buildTicketView,
  collectLiveMcpExportTicket,
};
