import { createDecipheriv, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

interface V3 {
  crypto: {
    cipher: string;
    ciphertext: string;
    cipherparams: { iv: string };
    kdf: string;
    kdfparams: { dklen: number; n: number; r: number; p: number; salt: string };
    mac: string;
  };
}

/**
 * Decrypts a Web3 Secret Storage v3 keystore (scrypt + aes-128-ctr) in memory. The password and the
 * key never touch a command line or a log, which is why this does not shell out to another tool.
 */
export function readKeystore(path: string, password: string) {
  const j = JSON.parse(readFileSync(path, "utf8")) as V3;
  const c = j.crypto;
  if (c.kdf !== "scrypt" || c.cipher !== "aes-128-ctr")
    throw new Error("unsupported keystore format");
  const k = c.kdfparams;
  const dk = scryptSync(Buffer.from(password), Buffer.from(k.salt, "hex"), k.dklen, {
    N: k.n,
    r: k.r,
    p: k.p,
    maxmem: 512 * 1024 * 1024,
  });
  const ct = Buffer.from(c.ciphertext, "hex");
  const mac = keccak256(toHex(Buffer.concat([dk.subarray(16, 32), ct])));
  if (mac.slice(2).toLowerCase() !== c.mac.toLowerCase())
    throw new Error("wrong keystore password");
  const d = createDecipheriv(
    "aes-128-ctr",
    dk.subarray(0, 16),
    Buffer.from(c.cipherparams.iv, "hex"),
  );
  const key = `0x${Buffer.concat([d.update(ct), d.final()]).toString("hex")}` as Hex;
  return privateKeyToAccount(key);
}
