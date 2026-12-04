import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { backupDatabase, restoreDatabase } from "@tallyback/database";
import { flag, loadDotEnv, opt, requireEnv } from "./lib/env";

loadDotEnv();
const restoring = flag("restore");
const env = requireEnv([
  restoring ? "RESTORE_DATABASE_URL" : "DATABASE_URL",
  "DATA_ENCRYPTION_KEY",
]);
const file = resolve(opt("file", ".private/backups/database.enc.json")!);
if (restoring) {
  const count = await restoreDatabase(
    env.RESTORE_DATABASE_URL!,
    env.DATA_ENCRYPTION_KEY!,
    readFileSync(file, "utf8"),
  );
  console.log(
    `Restored ${count} rows into the empty migrated target. Reconcile chain projections before serving traffic.`,
  );
} else {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, await backupDatabase(env.DATABASE_URL!, env.DATA_ENCRYPTION_KEY!), {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    `Encrypted database snapshot written to ${file}. Keep the encryption key separately.`,
  );
}
