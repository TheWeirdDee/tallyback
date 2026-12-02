import { execSync } from "node:child_process";
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  keccak256,
} from "viem";
import { type HDAccount, mnemonicToAccount } from "viem/accounts";
import {
  BASE_SEPOLIA_ID,
  CRON_TOPICS,
  LASNA,
  LASNA_ID,
  PAYMENT_CHAINS,
  UNICHAIN_SEPOLIA_ID,
  type DeploymentManifest,
  parseManifest,
} from "@tallyback/shared";
import { type AnvilHandle, startAnvil } from "./anvil";
import { artifacts } from "./artifacts";

/** Anvil's documented default development mnemonic. Public and test-only; never used on a live chain. */
const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";

export interface DevChain {
  chainId: number;
  anvil: AnvilHandle;
  rpc: string;
  pub: PublicClient;
  wallet: WalletClient;
}

export interface DevAccounts {
  deployer: HDAccount;
  operator: HDAccount;
  merchant: HDAccount;
  payerA: HDAccount;
  payerB: HDAccount;
  payerC: HDAccount;
  relayer: HDAccount;
  /** A second merchant wallet, so browser tests can start from an empty workspace. */
  merchant2: HDAccount;
}

/** The public Anvil test accounts. Test-only: these keys are published and never used on a live chain. */
export function devAccounts(): DevAccounts {
  const mk = (i: number) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i });
  return {
    deployer: mk(0),
    operator: mk(1),
    merchant: mk(2),
    payerA: mk(3),
    payerB: mk(4),
    payerC: mk(5),
    relayer: mk(6),
    merchant2: mk(7),
  };
}

export interface Devnet {
  base: DevChain;
  unichain: DevChain;
  lasna: DevChain;
  accounts: DevAccounts;
  manifest: DeploymentManifest;
  chainOf(chainId: number): DevChain;
  advanceTime(seconds: number): Promise<void>;
  /** Takes an EVM snapshot on every chain (used to simulate reorgs in tests). */
  snapshot(): Promise<Record<number, string>>;
  /** Reverts every chain to a snapshot and mines a fresh block so new block hashes differ. */
  revert(snap: Record<number, string>): Promise<void>;
  /** Mints test USDC and approves the escrow for an account on a payment chain. */
  fundPayer(chainId: number, who: Address, amountRaw: bigint): Promise<void>;
  stop(): Promise<void>;
}

const NOW = () => new Date().toISOString();

function viemChain(id: number, name: string, rpc: string, symbol: string) {
  return defineChain({
    id,
    name,
    nativeCurrency: { name: symbol, symbol, decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
}

async function makeChain(
  chainId: number,
  name: string,
  symbol: string,
  port?: number,
): Promise<DevChain> {
  const anvil = await startAnvil(chainId, port);
  const chain = viemChain(chainId, name, anvil.rpc, symbol);
  const transport = http(anvil.rpc, { retryCount: 0 });
  return {
    chainId,
    anvil,
    rpc: anvil.rpc,
    pub: createPublicClient({ chain, transport, cacheTime: 0, pollingInterval: 100 }),
    wallet: createWalletClient({ chain, transport }),
  };
}

async function rpc<T>(c: DevChain, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(c.rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

export async function setCode(c: DevChain, address: Address, code: Hex): Promise<void> {
  await rpc(c, "anvil_setCode", [address, code]);
}

export async function setStorage(
  c: DevChain,
  address: Address,
  slot: Hex,
  value: Hex,
): Promise<void> {
  await rpc(c, "anvil_setStorageAt", [address, slot, value]);
}

function head(): string {
  try {
    return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "0".repeat(40);
  }
}

/** Fixed RPC ports, for stacks whose web build needs to know the endpoints ahead of time. */
export interface DevPorts {
  base: number;
  unichain: number;
  lasna: number;
}

export interface DevnetOptions {
  ports?: DevPorts;
  /** Per-day registration cap on the coordinator. The public testnet deployment uses a small cap. */
  maxRegistrationsPerDay?: number;
  maxActiveInvoices?: number;
  /** Minimum invoice duration enforced by the coordinator. The public testnet uses 600. */
  minDurationSeconds?: number;
  cron?: "cron10" | "cron100" | "cron1000";
}

/**
 * Starts three Anvil chains (Base Sepolia 84532, Unichain Sepolia 1301, Lasna 5318007), places test
 * doubles at the real USDC, callback proxy and system contract addresses, deploys the real coordinator
 * and escrows, and returns a manifest of kind "isolated-test". This is a harness: it is not Reactive and
 * its evidence is never presented as live-network evidence.
 */
export interface DevChains {
  base: DevChain;
  unichain: DevChain;
  lasna: DevChain;
  accounts: DevAccounts;
  stopAll(): Promise<void>;
}

/** Three Anvil chains with the USDC, callback proxy and system doubles at the real addresses. No product contracts. */
export async function startDevChains(ports?: DevPorts): Promise<DevChains> {
  const [base, unichain, lasna] = await Promise.all([
    makeChain(BASE_SEPOLIA_ID, "Base Sepolia (dev harness)", "ETH", ports?.base),
    makeChain(UNICHAIN_SEPOLIA_ID, "Unichain Sepolia (dev harness)", "ETH", ports?.unichain),
    makeChain(LASNA_ID, "Reactive Lasna (dev harness)", "lREACT", ports?.lasna),
  ]);

  const accounts = devAccounts();

  const send = async (c: DevChain, hash: Hex) => {
    const r = await c.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`tx reverted: ${hash}`);
    return r;
  };
  const deploy = async (c: DevChain, abi: unknown, bytecode: Hex, args: unknown[]) => {
    const hash = await c.wallet.deployContract({
      account: accounts.deployer,
      chain: c.wallet.chain,
      abi: abi as never,
      bytecode,
      args: args as never,
    });
    const receipt = await send(c, hash);
    return { address: getAddress(receipt.contractAddress!), receipt };
  };

  const usdcArt = artifacts.usdc();
  const proxyArt = artifacts.proxy();
  const systemArt = artifacts.system();

  // Test doubles at the real addresses. USDC keeps its name and symbol by copying storage slots 3 and 4.
  for (const [c, def] of [
    [base, PAYMENT_CHAINS[0]],
    [unichain, PAYMENT_CHAINS[1]],
  ] as const) {
    const tmp = await deploy(c, usdcArt.abi, usdcArt.bytecode, []);
    const code = (await c.pub.getCode({ address: tmp.address }))!;
    await setCode(c, def.usdc, code);
    for (const slot of ["0x3", "0x4"] as const) {
      const v = await rpc<Hex>(c, "eth_getStorageAt", [tmp.address, slot, "latest"]);
      await setStorage(c, def.usdc, `0x${slot.slice(2).padStart(64, "0")}` as Hex, v);
    }
    await setCode(c, def.callbackProxy, proxyArt.deployedBytecode);
  }
  await setCode(lasna, LASNA.systemContract, systemArt.deployedBytecode);
  return {
    base,
    unichain,
    lasna,
    accounts,
    stopAll: () =>
      Promise.all([base, unichain, lasna].map((c) => c.anvil.stop())).then(() => undefined),
  };
}

export async function startDevnet(opts: DevnetOptions = {}): Promise<Devnet> {
  const minDuration = opts.minDurationSeconds ?? 60;
  const cron = opts.cron ?? "cron10";
  const { base, unichain, lasna, accounts } = await startDevChains(opts.ports);
  const send = async (c: DevChain, hash: Hex) => {
    const r = await c.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`tx reverted: ${hash}`);
    return r;
  };
  const deploy = async (c: DevChain, abi: unknown, bytecode: Hex, args: unknown[]) => {
    const hash = await c.wallet.deployContract({
      account: accounts.deployer,
      chain: c.wallet.chain,
      abi: abi as never,
      bytecode,
      args: args as never,
    });
    const receipt = await send(c, hash);
    return { address: getAddress(receipt.contractAddress!), receipt };
  };
  const usdcArt = artifacts.usdc();
  const coordArt = artifacts.coordinator();
  const escArt = artifacts.escrow();
  const cronTopic = CRON_TOPICS[cron];

  const coord = await deploy(lasna, coordArt.abi, coordArt.bytecode, [
    accounts.deployer.address,
    accounts.operator.address,
    {
      baseChainId: BigInt(BASE_SEPOLIA_ID),
      unichainChainId: BigInt(UNICHAIN_SEPOLIA_ID),
      minDuration: BigInt(minDuration),
      maxDuration: BigInt(30 * 86400),
      maxActiveInvoices: opts.maxActiveInvoices ?? 100,
      maxRegistrationsPerDay: opts.maxRegistrationsPerDay ?? 10,
      cronTopic: BigInt(cronTopic),
    },
  ]);
  const maxLiability = 1_000_000n * 1_000_000n;
  const escBase = await deploy(base, escArt.abi, escArt.bytecode, [
    PAYMENT_CHAINS[0].callbackProxy,
    coord.address,
    PAYMENT_CHAINS[0].usdc,
    maxLiability,
    20,
  ]);
  const escUni = await deploy(unichain, escArt.abi, escArt.bytecode, [
    PAYMENT_CHAINS[1].callbackProxy,
    coord.address,
    PAYMENT_CHAINS[1].usdc,
    maxLiability,
    20,
  ]);

  const configureTx = await lasna.wallet.writeContract({
    account: accounts.deployer,
    chain: lasna.wallet.chain,
    address: coord.address,
    abi: coordArt.abi,
    functionName: "configureRegistry",
    args: [escBase.address, escUni.address, PAYMENT_CHAINS[0].usdc, PAYMENT_CHAINS[1].usdc],
  });
  await send(lasna, configureTx);
  const freezeTx = await lasna.wallet.writeContract({
    account: accounts.deployer,
    chain: lasna.wallet.chain,
    address: coord.address,
    abi: coordArt.abi,
    functionName: "freezeRegistryAndSubscribe",
    args: [],
  });
  const freezeReceipt = await send(lasna, freezeTx);

  const codeHash = async (c: DevChain, a: Address) =>
    keccak256((await c.pub.getCode({ address: a }))!);
  const verification = {
    status: "unverified" as const,
    verifier: null,
    url: null,
    checkedAt: NOW(),
    note: "Isolated dev harness; no explorer.",
  };
  const contractRecord = async (
    c: DevChain,
    d: { address: Address; receipt: { transactionHash: Hex; blockNumber: bigint; blockHash: Hex } },
  ) => ({
    address: d.address,
    deployTx: d.receipt.transactionHash,
    deployBlock: Number(d.receipt.blockNumber),
    deployBlockHash: d.receipt.blockHash,
    deployedAt: NOW(),
    runtimeCodeHash: await codeHash(c, d.address),
    verification,
  });
  const chainRecord = async (
    c: DevChain,
    def: (typeof PAYMENT_CHAINS)[number],
    esc: {
      address: Address;
      receipt: { transactionHash: Hex; blockNumber: bigint; blockHash: Hex };
    },
  ) => ({
    chainId: def.id as number,
    name: `${def.name} (dev harness)`,
    rpcPublicRef: "https://devnet.invalid/",
    explorer: def.explorer,
    nativeSymbol: def.nativeSymbol,
    callbackProxy: def.callbackProxy,
    token: { address: def.usdc, symbol: "USDC" as const, decimals: 6 as const },
    escrow: await contractRecord(c, esc),
    limits: { maxLiabilityRaw: maxLiability.toString(), maxDepositsPerInvoice: 20 },
  });

  const gas = {
    prepare: 300_000,
    open: 250_000,
    close: 250_000,
    release: 350_000,
    refund: 350_000,
    pauseIntake: 200_000,
  };
  const manifest = parseManifest({
    schemaVersion: 1,
    kind: "isolated-test",
    environment: "testnet",
    deploymentId: `devnet-${Date.now()}`,
    generatedAt: NOW(),
    sourceCommit: head(),
    abiVersion: "tallyback-v1",
    compiler: { solc: "0.8.29", evmVersion: "cancun", optimizerRuns: 200, viaIR: true },
    owner: accounts.deployer.address,
    operator: accounts.operator.address,
    lasna: {
      chainId: LASNA_ID,
      name: "Reactive Lasna (dev harness)",
      rpcPublicRef: "https://devnet.invalid/",
      explorer: LASNA.explorer,
      systemContract: LASNA.systemContract,
      coordinator: await contractRecord(lasna, coord),
      registry: {
        configureTx,
        freezeTx,
        frozenAtBlock: Number(freezeReceipt.blockNumber),
      },
      cron: { emitter: LASNA.cronEmitter, topic0: cronTopic, interval: cron },
      limits: {
        minDurationSeconds: minDuration,
        maxDurationSeconds: 30 * 86400,
        maxActiveInvoices: opts.maxActiveInvoices ?? 100,
        maxRegistrationsPerDay: opts.maxRegistrationsPerDay ?? 10,
      },
    },
    base: await chainRecord(base, PAYMENT_CHAINS[0], escBase),
    unichain: await chainRecord(unichain, PAYMENT_CHAINS[1], escUni),
    gasProfile: { ...gas, measuredAt: null, note: "Isolated dev harness defaults." },
    funding: {
      initialCoordinatorLReact: "0",
      initialEscrowNativeBase: "0",
      initialEscrowNativeUnichain: "0",
    },
  });

  const chains = [base, unichain, lasna];
  const dn: Devnet = {
    base,
    unichain,
    lasna,
    accounts,
    manifest,
    chainOf(id) {
      const c = chains.find((x) => x.chainId === id);
      if (!c) throw new Error(`no devnet chain ${id}`);
      return c;
    },
    async advanceTime(seconds) {
      for (const c of chains) {
        await rpc(c, "evm_increaseTime", [seconds]);
        await rpc(c, "evm_mine", []);
      }
    },
    async snapshot() {
      const out: Record<number, string> = {};
      for (const c of chains) out[c.chainId] = await rpc<string>(c, "evm_snapshot", []);
      return out;
    },
    async revert(snap) {
      for (const c of chains) {
        const ok = await rpc<boolean>(c, "evm_revert", [snap[c.chainId]]);
        if (!ok) throw new Error(`evm_revert failed on ${c.chainId}`);
        await rpc(c, "evm_increaseTime", [3]);
        await rpc(c, "evm_mine", []);
      }
    },
    async fundPayer(chainId, who, amountRaw) {
      const c = dn.chainOf(chainId);
      const def = PAYMENT_CHAINS.find((x) => x.id === chainId)!;
      const esc = chainId === BASE_SEPOLIA_ID ? escBase.address : escUni.address;
      const mint = await c.wallet.writeContract({
        account: accounts.deployer,
        chain: c.wallet.chain,
        address: def.usdc,
        abi: usdcArt.abi,
        functionName: "mint",
        args: [who, amountRaw],
      });
      await send(c, mint);
      void esc;
    },
    async stop() {
      await Promise.all(chains.map((c) => c.anvil.stop()));
    },
  };
  return dn;
}
