import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { runStudioCourseEditLogIntegration } from "./tests/studio-course-edit-log-runner.mjs";

const command = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const pnpmShell = process.platform === "win32";
const sqlTestPaths = [
  "scripts/db/tests/certificate-analytics.integration.sql",
  "scripts/db/tests/project-moderation.integration.sql",
  "scripts/db/tests/xp-rpc-boundary.integration.sql",
  "scripts/db/tests/feed-xp-suggestions.integration.sql",
  "scripts/db/tests/feed-people-timelines.integration.sql",
  "scripts/db/tests/app-course-import-phase.integration.sql",
  "scripts/db/tests/course-updating-completion.integration.sql",
  "scripts/db/tests/xp-leaderboard.integration.sql",
  "scripts/db/tests/qa661-xp-feed-wallet.integration.sql",
  "scripts/db/tests/profile-name-integrity.integration.sql",
  "scripts/db/tests/avatar-seed.integration.sql",
  "scripts/db/tests/avatar-config.integration.sql",
  "scripts/db/tests/learner-ai-retirement.integration.sql",
  "scripts/db/tests/project-submission.integration.sql",
  "scripts/db/tests/project-localization.integration.sql",
  "scripts/db/tests/project-translation-quota.integration.sql",
  "scripts/db/tests/rate-limit.integration.sql",
  "scripts/db/tests/project-auto-translation.integration.sql",
  "scripts/db/tests/project-moderation-queue.integration.sql",
  "scripts/db/tests/jobs-mvp.integration.sql",
  "scripts/db/tests/email-center.integration.sql",
  "scripts/db/tests/career-tracks-retirement.integration.sql",
  "scripts/db/tests/hackathon-taxonomy-contract.integration.sql",
  "scripts/db/tests/search-public.integration.sql",
  "scripts/db/tests/search-trending-abuse.integration.sql",
  "scripts/db/tests/notification-storage-abuse.integration.sql",
  "scripts/db/tests/public-media-cdn.integration.sql",
  "scripts/db/tests/blog-posts.integration.sql",
].map((path) => resolve(process.cwd(), path));

console.log("===============================================================================");
console.log(" CORELIA DB OPTIMIZATION: LOCAL DISPOSABLE DATABASE INTEGRATION GATE");
console.log(" Target: Pinned strictly to local disposable database (--local)");
console.log("===============================================================================\n");

// 0. Remote Safety Check: Ensure we never run against remote
if (process.env.SUPABASE_DB_URL && !process.env.SUPABASE_DB_URL.includes("127.0.0.1") && !process.env.SUPABASE_DB_URL.includes("localhost")) {
  console.error("[REMOTE_SAFETY_VIOLATION] Refusing to run local verification against non-local database URL.");
  process.exit(1);
}

// 1. Check Docker environment
console.log("[STEP 1/4] Checking Docker daemon status...");
try {
  execFileSync("docker", ["info"], { stdio: "ignore", shell: false });
  console.log("✓ Docker daemon is active and responsive.\n");
} catch (dockerErr) {
  console.error("\n[BLOCKED_DOCKER_DAEMON] Local Docker engine is stopped or unreachable.");
  console.error("Diagnostic: Unable to connect to local docker engine pipe / socket.");
  console.error("Resolution:");
  console.error("  1. Start Docker Desktop (Windows/macOS) or run 'systemctl start docker' (Linux).");
  console.error("  2. Re-run 'pnpm db:verify:local'.");
  console.error("Hard Safety: This gate is strictly pinned to --local and will never target remote environments.");
  process.exit(1);
}

// 2. Clean recreate from zero
console.log("[STEP 2/4] Executing clean recreate from zero via canonical migration chain...");
try {
  const resetArgs = ["exec", "supabase", "db", "reset", "--local", "--no-seed", "--yes"];
  execFileSync(command, resetArgs, { stdio: "inherit", shell: pnpmShell });
  console.log("✓ Database cleanly recreated. All migrations applied successfully.\n");
} catch (resetErr) {
  console.error("\n[MIGRATION_RESET_FAILURE] Failed to reset and apply canonical migration chain.");
  console.error("Diagnostic: A migration syntax error, constraint conflict, or migration order issue occurred.");
  process.exit(1);
}

// 3. Execute retained SQL integration suite.
console.log("[STEP 3/4] Executing retained SQL integration assertions...");
for (const sqlTestPath of sqlTestPaths) {
  if (!existsSync(sqlTestPath)) {
    console.error(`\n[HARNESS_CONFIGURATION_FAILURE] SQL integration test file missing at ${sqlTestPath}`);
    process.exit(1);
  }

  try {
    if (["app-course-import-phase.integration.sql", "certificate-analytics.integration.sql", "project-moderation.integration.sql", "xp-rpc-boundary.integration.sql", "feed-xp-suggestions.integration.sql", "feed-people-timelines.integration.sql", "course-updating-completion.integration.sql", "xp-leaderboard.integration.sql", "qa661-xp-feed-wallet.integration.sql", "notification-storage-abuse.integration.sql"].some((name) => sqlTestPath.endsWith(name))) {
      execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
        input: readFileSync(resolve(sqlTestPath)), stdio: ["pipe", "inherit", "inherit"],
      });
      continue;
    }
    const queryArgs = ["exec", "supabase", "db", "query", "--local", "--file", sqlTestPath];
    execFileSync(command, queryArgs, { stdio: "inherit", shell: pnpmShell });
  } catch (sqlErr) {
    console.error(`\n[INTEGRATION_SQL_FAILURE] SQL assertion failed in ${sqlTestPath}.`);
    process.exit(1);
  }
}
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/hackathon-edit-policy.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/project-team-capacity.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync(process.execPath, ["scripts/db/tests/project-team-capacity-concurrency.mjs"], { stdio: "inherit" });
// This suite contains explicit transaction control and multiple statements, so
// run it through psql instead of the single prepared statement used by
// `supabase db query --file`.
try {
  execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
    input: readFileSync(resolve("scripts/db/tests/revert-course-completion.integration.sql")),
    stdio: ["pipe", "inherit", "inherit"],
  });
} catch {
  console.error("\n[INTEGRATION_SQL_FAILURE] SQL assertion failed in scripts/db/tests/revert-course-completion.integration.sql.");
  process.exit(1);
}
// This suite exercises JWT roles in a transaction and needs a multi-statement client.
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/learning-system.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/learning-audit.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync(process.execPath, ["scripts/db/tests/learning-concurrency.mjs"], { stdio: "inherit" });
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/learning-policy-scope.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/learning-course-save.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/learning-translation.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/learning-multilanguage.integration.sql")),
  stdio: ["pipe", "inherit", "inherit"],
});
execFileSync(process.execPath, ["scripts/db/tests/learning-policy-postgrest.integration.mjs"], { stdio: "inherit" });
execFileSync(process.execPath, ["scripts/db/tests/public-media-cdn-storage.integration.mjs"], { stdio: "inherit" });
console.log("✓ SQL integration test suites executed successfully.\n");

execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/social-notifications.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});

execFileSync(process.execPath, ["scripts/db/tests/studio-agent-prompts.integration.mjs"], { stdio: "inherit" });

// Verify the Vault-backed Studio tick schedule without executing its HTTP command.
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-tick-scheduler.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});

// Run pause/continue assertions in a multi-statement transaction and roll fixtures back.
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-run-pause-continue.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});

// Multi-statement role-switching suite: run through psql.
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-catalog-rls.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-run-events.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-catalog-research.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-catalog-ranking.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-start-gate.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-multilanguage.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-courses-drop-priority.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-expire-drafts.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-finish-run-closes-steps.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
execFileSync("docker", ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
  input: readFileSync(resolve("scripts/db/tests/studio-courses-scope-note.integration.sql")), stdio: ["pipe", "inherit", "inherit"],
});
// Role-switching and psql meta-command coverage needs a multi-statement client.
// The finally-style cleanup also removes committed fixtures if an assertion fails.
runStudioCourseEditLogIntegration();

// 4. Exercise the exact Jobs relationship through the local PostgREST server.
console.log("[STEP 4/4] Executing Jobs PostgREST relationship smoke...");
try {
  execFileSync(command, ["exec", "node", "scripts/db/tests/jobs-postgrest.integration.mjs"], {
    stdio: "inherit",
    shell: pnpmShell,
  });
  console.log("✓ Jobs PostgREST relationship smoke executed successfully.\n");
} catch (postgrestErr) {
  console.error("\n[POSTGREST_INTEGRATION_FAILURE] Jobs relationship smoke failed.");
  process.exit(1);
}

console.log("===============================================================================");
console.log(" ALL DATABASE INTEGRATION GATES PASSED (100% SUCCESS)");
console.log("===============================================================================");
