import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Abi, Hex } from "viem";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const out = resolve(root, "packages/contracts/out");

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
  deployedBytecode: Hex;
}

/** Reads a forge artifact. Run `pnpm contracts:build` first. */
export function artifact(file: string, name: string): Artifact {
  const path = resolve(out, `${file}.sol`, `${name}.json`);
  const j = JSON.parse(readFileSync(path, "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
    deployedBytecode: { object: Hex };
  };
  return { abi: j.abi, bytecode: j.bytecode.object, deployedBytecode: j.deployedBytecode.object };
}

export const artifacts = {
  coordinator: () => artifact("InvoiceCoordinator", "InvoiceCoordinator"),
  escrow: () => artifact("InvoiceEscrow", "InvoiceEscrow"),
  usdc: () => artifact("MockUSDC", "MockUSDC"),
  proxy: () => artifact("MockProxy", "MockProxy"),
  system: () => artifact("MockSystem", "MockSystem"),
};
