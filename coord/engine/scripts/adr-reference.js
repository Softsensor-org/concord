"use strict";

// Shared with the existing ADR gate: plan-input validation must use the same
// identifier interpretation as review/closeout, including document references.
function normalizeAdrRef(value) {
  const match = String(value || "").match(/(?:ADR[-\s:]?)?([0-9]{4})\b/);
  return match ? match[1] : null;
}

const { resolvePlanEvidence } = require("./plan-evidence-supersession.js");

function buildAdrRiskText(row, planState) {
  const activeInvariants = resolvePlanEvidence(planState || {}).critical_invariants;
  return [
    row?.Description,
    row?.Type,
    planState?.security_surface,
    ...(planState?.intended_files || []),
    ...(planState?.change_summary || []),
    ...activeInvariants,
    ...(planState?.requirement_closure || []),
  ].join("\n");
}

function requiresDecision(row, planState, riskPattern) {
  const declared = planState?.decision_required;
  if (declared && typeof declared === "object") {
    if (declared.required === true) return true;
    if (["required", "deferred"].includes(String(declared.status || ""))) return true;
    if (declared.required === false || ["not-required", "waived", "investigating"].includes(String(declared.status || ""))) return false;
  }
  return riskPattern.test(buildAdrRiskText(row, planState));
}

function decisionEvidence(planState, discoveryPattern) {
  const activeInvariants = resolvePlanEvidence(planState || {}).critical_invariants;
  const declared = planState?.decision_required && typeof planState.decision_required === "object"
    ? planState.decision_required
    : {};
  const text = [
    ...(planState?.adr_refs || []),
    ...(Array.isArray(declared.adr_refs) ? declared.adr_refs : []),
    declared.waiver,
    declared.status,
    declared.reason,
    ...activeInvariants,
    ...(planState?.requirement_closure || []),
  ].join("\n");
  const inlineRefs = Array.from(text.matchAll(/\bADR[-\s:]?([0-9]{4})\b/gi)).map((match) => match[1]);
  const adrRefs = Array.from(new Set([
    ...(planState?.adr_refs || []),
    ...(Array.isArray(declared.adr_refs) ? declared.adr_refs : []),
    ...inlineRefs,
  ].map((value) => String(value || "").trim()).filter(Boolean)));
  return {
    adr_refs: adrRefs,
    hasWaiver: Boolean(declared.waiver) || /\b(?:adr|decision)\s+waiv(?:er|ed)\s*:/i.test(text),
    hasInvestigationStatus: ["investigating", "not-required"].includes(String(declared.status || "")) || discoveryPattern.test(text),
  };
}

module.exports = { decisionEvidence, normalizeAdrRef, buildAdrRiskText, requiresDecision };
