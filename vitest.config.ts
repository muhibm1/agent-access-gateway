import { defineConfig } from "vitest/config";

// A fixed key for the tests only. Real deployments supply their own through GATEWAY_AUDIT_KEY_FILE.
const TEST_AUDIT_KEY = "7465737420617564697420686d6163206b657920666f7220746573747320206f6e6c79";
const env = { GATEWAY_AUDIT_KEY: TEST_AUDIT_KEY };

// Four runs: every test against the in-memory mock, and the seven guarantee tests again with the gateway talking to
// the fake ServiceNow over HTTP through the REST client, once more with token exchange against the fake token
// endpoint (the backend is chosen by AAG_BACKEND), and once more with every shared store in Postgres (AAG_STORE).
// The global setup starts a throwaway Postgres server for the run.
export default defineConfig({
  test: {
    testTimeout: 20000,
    globalSetup: ["test/global-setup-pg.ts"],
    projects: [
      { extends: true, test: { name: "mock", include: ["test/**/*.test.ts"], env: { ...env, AAG_BACKEND: "mock" } } },
      { extends: true, test: { name: "rest", include: ["test/guarantees.test.ts"], env: { ...env, AAG_BACKEND: "rest" } } },
      { extends: true, test: { name: "exchange", include: ["test/guarantees.test.ts"], env: { ...env, AAG_BACKEND: "exchange" } } },
      { extends: true, test: { name: "postgres", include: ["test/guarantees.test.ts"], env: { ...env, AAG_BACKEND: "mock", AAG_STORE: "postgres" } } },
    ],
  },
});
