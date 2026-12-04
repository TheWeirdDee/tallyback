/**
 * pnpm fund:lreact <from-keystore-name> <eth-amount> [--to 0x...]
 *
 * Turns Base Sepolia ETH into Lasna lREACT through Reactive's faucet contract on Base Sepolia
 * (`request(address)`, 1 ETH gives 100 lREACT per the Reactive docs). The lREACT is minted on Lasna to the
 * sending wallet, or to --to. Before sending it checks that the faucet's code contains the `request(address)`
 * selector, and it keeps 0.0005 ETH behind for gas.
 *
 * Examples:
 *   pnpm fund:lreact deployer 0.1                 # 10 lREACT to the deployer
 *   pnpm fund:lreact deployer 0.05 --to 0xKEEPER  # 5 lREACT straight to the keeper
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  encodeFunctionData,
  formatEther,
  isAddress,
  parseAbi,
  parseEther,
  type Address,
} from "viem";
import { BASE_SEPOLIA_ID, FAUCETS, LASNA, LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";
import { loadDotEnv, opt } from "./lib/env";
import { readKeystore } from "./lib/keystore";
import { liveChain } from "./lib/live";

loadDotEnv();
const [name, amount] = process.argv.slice(2).filter((a) => !a.startsWith("--") && !isAddress(a));
if (!name || !amount || !/^\d+(\.\d+)?$/.test(amount)) {
  console.error("Usage: pnpm fund:lreact <from-keystore-name> <eth-amount> [--to 0x...]");
  process.exit(2);
}
const from = readKeystore(
  resolve(".secrets/keystores", name),
  readFileSync(process.env.KEYSTORE_PASSWORD_FILE || ".secrets/keystore.pass", "utf8").trim(),
);
const to = (opt("to", from.address) as Address) ?? from.address;
if (!isAddress(to)) throw new Error(`--to is not an address: ${to}`);
const value = parseEther(amount);
if (value > parseEther("5")) throw new Error("The faucet accepts at most 5 ETH per request.");

const base = liveChain(BASE_SEPOLIA_ID, process.env.BASE_RPC_URL || PAYMENT_CHAINS[0].publicRpc);
const lasna = liveChain(LASNA_ID, process.env.LASNA_RPC_URL || LASNA.publicRpc);
const faucet = FAUCETS.lasnaFaucetOnBase;
const abi = parseAbi(["function request(address receiver) payable"]);
const data = encodeFunctionData({ abi, functionName: "request", args: [to] });
const code = (await base.pub.getCode({ address: faucet })) ?? "0x";
if (!code.toLowerCase().includes(data.slice(2, 10).toLowerCase()))
  throw new Error(`No request(address) entry point in the code at ${faucet}; not sending.`);

const have = await base.pub.getBalance({ address: from.address });
if (have < value + parseEther("0.0005"))
  throw new Error(
    `${name} has ${formatEther(have)} ETH on Base Sepolia; needs ${amount} plus 0.0005 for gas.`,
  );
const before = await lasna.pub.getBalance({ address: to });
const w = base.wallet(from);
const hash = await w.sendTransaction({ account: from, chain: w.chain, to: faucet, data, value });
const r = await base.pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
if (r.status !== "success") throw new Error(`Faucet request reverted: ${hash}`);
console.log(
  `Sent ${amount} ETH to the faucet for ${to} in ${hash}. Waiting for lREACT on Lasna...`,
);
for (let i = 0; i < 60; i++) {
  const now = await lasna.pub.getBalance({ address: to });
  if (now > before) {
    console.log(`${to} now holds ${formatEther(now)} lREACT (+${formatEther(now - before)}).`);
    process.exit(0);
  }
  await new Promise((res) => setTimeout(res, 5_000));
}
console.log(
  "No lREACT has arrived after 5 minutes. The faucet bridge may be slow; check again later.",
);
