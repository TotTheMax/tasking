#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const args = process.argv.slice(2);
let pattern = "";
let only = "";

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--help" || arg === "-h") {
    printHelp();
    process.exit(0);
  }
  if (arg === "--only") {
    only = args[++i] ?? "";
    continue;
  }
  if (arg.startsWith("--only=")) {
    only = arg.slice("--only=".length);
    continue;
  }
  if (arg.startsWith("-")) {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
  if (pattern === "") pattern = arg;
}

const env = { ...process.env, INTEGRATION: "1", CARD_ACTIONS: "1" };
if (only !== "") env.SMOKE_ONLY = only;

const vitest = join(
  process.cwd(),
  "node_modules",
  ".bin",
  process.platform === "win32" ? "vitest.cmd" : "vitest",
);
const vitestArgs = ["run", "tests/integration-card-actions.test.ts"];
if (pattern !== "") vitestArgs.push("-t", pattern);

console.log(
  `>>> card smoke: ${pattern === "" ? "all scenarios" : pattern}${only === "" ? "" : ` (step ${only})`}`,
);
const result = spawnSync(vitest, vitestArgs, { stdio: "inherit", env });
process.exit(result.status ?? 1);

function printHelp() {
  console.log(`Usage: npm run smoke:card -- [scenario] [--only <step>]

Examples:
  npm run smoke:card                 # run every card-action scenario
  npm run smoke:card -- export       # only the export scenario
  npm run smoke:card -- export --only combined
  npm run smoke:card -- export --only result

Requires INTEGRATION credentials (.env). A human clicks the real Feishu card;
the harness posts the card, observes callbacks, and asserts server-side effects.`);
}
