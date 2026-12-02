/**
 * pnpm setup
 *
 * Checks the toolchain, fetches the contract dependencies, installs packages, builds the contracts and
 * creates .env with freshly generated secrets. It sends no transactions and spends nothing.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const foundryBin = join(homedir(), ".foundry", "bin");
process.env.PATH = `${foundryBin}:${process.env.PATH}`;

const run = (cmd: string, args: string[], cwd?: string) => {
  console.log(`> ${[cmd, ...args].join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd });
  if (r.status !== 0) {
    console.error(`\nFailed: ${cmd} ${args.join(" ")}`);
    process.exit(1);
  }
};
const version = (cmd: string, args = ["--version"]): string | null => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8" }).trim().split("\n")[0]!;
  } catch {
    return null;
  }
};

const problems: string[] = [];
const [major, minor] = process.versions.node.split(".").map(Number);
if (major! < 22 || (major === 22 && minor! < 12))
  problems.push(`Node 22.12 or newer is required (found ${process.versions.node}). See .nvmrc.`);
const pnpm = version("pnpm");
if (!pnpm) problems.push("pnpm 10 is required: https://pnpm.io/installation");
const forge = version("forge");
if (!forge)
  problems.push(
    "Foundry is required for the contracts: https://book.getfoundry.sh/getting-started/installation",
  );
if (!version("git")) problems.push("git is required");
if (problems.length) {
  console.error("Missing prerequisites:\n - " + problems.join("\n - "));
  process.exit(1);
}
console.log(`Node ${process.versions.node}, pnpm ${pnpm}, ${forge}`);

run("git", ["submodule", "update", "--init", "--recursive"]);
run("pnpm", ["install", "--frozen-lockfile"]);
run("forge", ["build"], "packages/contracts");
run("pnpm", ["contracts:abi"]);

if (!existsSync(".env")) {
  copyFileSync(".env.example", ".env");
  let env = readFileSync(".env", "utf8");
  env = env.replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${randomBytes(32).toString("hex")}`);
  env = env.replace(
    /^DATA_ENCRYPTION_KEY=.*$/m,
    `DATA_ENCRYPTION_KEY=${randomBytes(32).toString("hex")}`,
  );
  writeFileSync(".env", env, { mode: 0o600 });
  console.log("Created .env with new random secrets (keep it out of git).");
} else {
  console.log(".env already exists; left untouched.");
}

console.log(`
Setup complete. Nothing was deployed and no funds were used.

Next:
  pnpm dev            local isolated stack: three Anvil chains, the real contracts, API, worker and web
  pnpm test           contract tests and package tests
  pnpm test:e2e       browser end-to-end tests against the local stack

The local stack needs PostgreSQL (see README, "Run it locally").`);
