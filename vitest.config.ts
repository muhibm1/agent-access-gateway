import { defineConfig } from "vitest/config";

// A fixed key for the tests only. Real deployments supply their own through GATEWAY_AUDIT_KEY_FILE.
const TEST_AUDIT_KEY = "7465737420617564697420686d6163206b657920666f7220746573747320206f6e6c79";

export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 20000, env: { GATEWAY_AUDIT_KEY: TEST_AUDIT_KEY } } });
