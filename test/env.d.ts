import type { D1Migration } from "cloudflare:test";
import type { Env as WorkerEnv } from "../src/config.js";

declare global {
  namespace Cloudflare {
    /** `env` inside a test is the worker's own Env, plus the migrations to apply. */
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

export {};
