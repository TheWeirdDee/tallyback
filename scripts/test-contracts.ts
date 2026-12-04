import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const fork = process.argv.includes("--fork");
const result = spawnSync(
  process.platform === "win32" ? "forge.exe" : "forge",
  ["test", fork ? "--match-path" : "--no-match-path", "test/integration/*"],
  {
    cwd: resolve("packages/contracts"),
    stdio: "inherit",
    env: { ...process.env, ...(fork ? { RUN_FORK_TESTS: "1" } : {}) },
  },
);
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
