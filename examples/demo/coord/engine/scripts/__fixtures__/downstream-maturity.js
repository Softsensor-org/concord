"use strict";

// Synthetic, public-safe profiles exercise source-observation and fixture paths.
// Aliases and commit IDs are test data, not adopter identities or observed outcomes.
const repositories = [
  ["U", "user-service"], ["P", "performance-service"], ["S", "schedule-service"], ["D", "messaging-service"],
  ["Y", "payroll-service"], ["L", "signaling-service"], ["A", "presence-service"], ["C", "callback-service"],
  ["T", "messaging-gateway"], ["F", "fleet-web"], ["E", "schedule-console"], ["O", "performance-console"],
  ["I", "admin-console"], ["G", "messaging-web"], ["J", "payroll-web"], ["R", "fleet-mobile"],
  ["N", "driver-mobile"], ["K", "chat-mobile"], ["Q", "mobile-admin"], ["Z", "mobile-driver"],
  ["H", "policy-service"], ["M", "platform-infra"],
].map(([code, name]) => ({ code, name }));

const observations = [
  { evidence_class: "observed-source", repository: "A", head: "1".repeat(40),
    paths: ["package.json", "test/unit.test.mjs", "test/integration.test.mjs", ".github/workflows/ci.yml"],
    facts: { test: "node --test test/", unit: "node --test test/unit.test.mjs", integration: "node --test test/integration.test.mjs",
      pull_request_jobs: ["unit", "integration"], integration_infra: "cache + message broker" },
    limitation: "source configuration only; no hosted run result or selected-suite evidence supplied" },
  { evidence_class: "observed-source", repository: "Z", head: "2".repeat(40),
    paths: ["package.json", "src/tests/store.test.ts", "__tests__/App.test.tsx", ".github/workflows/staging-deploy.yml", ".github/workflows/production-deploy.yml"],
    facts: { test: "jest --coverage --watchman=false", tests: ["src/tests/store.test.ts", "__tests__/App.test.tsx"],
      staging: "Build Android package; upload artifact to beta distribution", production: "Build signed release artifacts, retrieve the exact package from artifact storage, then submit it to the production app store" },
    limitation: "workflow and test source only; no device journey, hosted build, or store publication run observed" },
];

const simulatedMobileEvents = ["final-edit", "save", "build", "upload", "upload-confirmed"].map((event) => ({
  event, artifact_sha256: "a".repeat(64), evidence_class: "simulated-fixture",
}));

module.exports = { repositories, observations, simulatedMobileEvents };
