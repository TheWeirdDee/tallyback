/**
 * pnpm wallet:new <name> [--dir .secrets/keystores]
 *
 * Creates a new test wallet as an encrypted keystore and prints its public address. The password comes from
 * KEYSTORE_PASSWORD_FILE (default .secrets/keystore.pass), is never taken from the command line, and the
 * key is never printed. Refuses to overwrite an existing file.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { opt } from "./lib/env";
import { writeKeystore } from "./lib/keystore";

const name = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!name || !/^[A-Za-z0-9_-]{1,40}$/.test(name)) {
  console.error("Usage: pnpm wallet:new <name>   (letters, digits, - and _)");
  process.exit(2);
}
const passFile = resolve(process.env.KEYSTORE_PASSWORD_FILE ?? ".secrets/keystore.pass");
const password = readFileSync(passFile, "utf8").trim();
const path = resolve(opt("dir", ".secrets/keystores")!, name);
const address = writeKeystore(path, password);
console.log(`${name} ${address}`);
console.log(`Keystore written to ${path}. Fund the address with test tokens only.`);
