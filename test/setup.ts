import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach } from "vitest";

/**
 * Vitest 4 isolates storage per file rather than per test. Reset every binding
 * and reapply the committed schema before each test to preserve the suite's
 * original isolation contract.
 */
beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
