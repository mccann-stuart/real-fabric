import { spawnSync } from "node:child_process";

// Workers Builds ignores Wrangler custom-build configuration, so its default
// deploy command needs the static assets to exist before the deploy phase.
//
// This build is also the last gate before production: a merge to main deploys
// through it whether or not anyone ran the checks. Lint and tests therefore run
// here first, and a failure fails the install step, so the deploy phase never
// starts. Type-checking is part of `pnpm run build`.
if (process.env.WORKERS_CI !== "1") {
  process.exit(0);
}

const pnpmCommand = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

const steps = [
  { script: "lint", purpose: "Linting" },
  { script: "test", purpose: "Running the tests" },
  { script: "build", purpose: "Type-checking and building frontend assets" },
];

for (const { script, purpose } of steps) {
  console.log(`[workers-build] ${purpose} before Cloudflare deploy.`);

  const result = spawnSync(pnpmCommand, ["run", script], {
    env: process.env,
    stdio: "inherit",
  });

  if (result.error) {
    console.error(`[workers-build] Could not start "pnpm run ${script}": ${result.error.message}`);
    process.exit(1);
  }

  if (result.signal) {
    console.error(
      `[workers-build] "pnpm run ${script}" was terminated by signal ${result.signal}.`,
    );
    process.exit(1);
  }

  if (result.status !== 0) {
    console.error(`[workers-build] "pnpm run ${script}" failed, so nothing is deployed.`);
    process.exit(result.status ?? 1);
  }
}
