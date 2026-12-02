import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hex, keccak256 } from "viem";

interface Artifact {
  deployedBytecode: {
    object: Hex;
    immutableReferences: Record<string, { start: number; length: number }[]>;
  };
}

/** Zeroes the byte ranges the compiler fills with constructor-time immutables, so code can be compared. */
function mask(code: Hex, refs: Artifact["deployedBytecode"]["immutableReferences"]): string {
  const bytes = code.slice(2).split("");
  for (const list of Object.values(refs)) {
    for (const { start, length } of list) {
      for (let i = start * 2; i < (start + length) * 2 && i < bytes.length; i++) bytes[i] = "0";
    }
  }
  return bytes.join("").toLowerCase();
}

export function loadArtifact(outDir: string, file: string, name: string): Artifact {
  return JSON.parse(readFileSync(join(outDir, `${file}.sol`, `${name}.json`), "utf8")) as Artifact;
}

export interface CodeMatch {
  matches: boolean;
  onchainCodeHash: Hex;
  reason: string | null;
}

/**
 * Compares deployed runtime code with the compiler output for this repository, ignoring only the
 * immutable value slots. The CBOR metadata tail is compared too, so the exact sources must match.
 */
export function compareRuntimeCode(onchain: Hex | undefined, artifact: Artifact): CodeMatch {
  if (!onchain || onchain === "0x")
    return { matches: false, onchainCodeHash: keccak256("0x"), reason: "no code at the address" };
  const hash = keccak256(onchain);
  const want = mask(
    artifact.deployedBytecode.object,
    artifact.deployedBytecode.immutableReferences,
  );
  const got = mask(onchain, artifact.deployedBytecode.immutableReferences);
  if (want.length !== got.length)
    return {
      matches: false,
      onchainCodeHash: hash,
      reason: `code length differs (${got.length / 2} bytes on chain, ${want.length / 2} compiled)`,
    };
  return got === want
    ? { matches: true, onchainCodeHash: hash, reason: null }
    : {
        matches: false,
        onchainCodeHash: hash,
        reason: "runtime code differs from this repository's compiler output",
      };
}
