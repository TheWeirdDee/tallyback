import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type Abi,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  encodeDeployData,
  getAddress,
  keccak256,
} from "viem";
import {
  CALLBACK_GAS_KIND,
  CRON_TOPICS,
  LASNA,
  LASNA_ID,
  PAYMENT_CHAINS,
  parseManifest,
  type DeploymentManifest,
} from "@tallyback/shared";
import { erc20Abi, payableAbi } from "@tallyback/shared/abi";
import { resolve } from "node:path";

export interface DeployChain {
  chainId: number;
  name: string;
  pub: PublicClient;
  wallet: (account: Account) => WalletClient;
}

export interface DeployOptions {
  chains: { base: DeployChain; unichain: DeployChain; lasna: DeployChain };
  deployer: Account;
  operator: Address;
  kind: "testnet" | "isolated-test";
  params: {
    minDurationSeconds: number;
    maxDurationSeconds: number;
    maxActiveInvoices: number;
    maxRegistrationsPerDay: number;
    cron: "cron10" | "cron100" | "cron1000";
  };
  limits: { maxLiabilityRaw: bigint; maxDepositsPerInvoice: number };
  fund: { lreact: bigint; escrowNative: bigint; method: "depositTo" | "transfer" };
  gasProfile: {
    prepare: number;
    open: number;
    close: number;
    release: number;
    refund: number;
    pauseIntake: number;
  };
  statePath: string;
  manifestPath: string;
  commit: string;
  artifactsDir: string;
  rpcPublicRefs: { base: string; unichain: string; lasna: string };
  log?: (line: string) => void;
  /** Stop after preflight and print the plan. */
  dryRun?: boolean;
}

interface StepState {
  tx?: Hex;
  /** Signed transaction, persisted before broadcast so a crash can never cause a second send. */
  raw?: Hex;
  address?: Address;
  block?: number;
  blockHash?: Hex;
  done?: boolean;
}
interface DeployState {
  deploymentId: string;
  createdAt: string;
  steps: Record<string, StepState>;
}

const NOW = () => new Date().toISOString();

function artifact(dir: string, file: string, name: string) {
  const j = JSON.parse(readFileSync(resolve(dir, `${file}.sol`, `${name}.json`), "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
    deployedBytecode: { object: Hex };
  };
  return { abi: j.abi, bytecode: j.bytecode.object, deployedBytecode: j.deployedBytecode.object };
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o644 });
  renameSync(tmp, path);
}

/**
 * Deploys coordinator and escrows in the order the Omni docs require, configures and freezes the
 * registry, funds the contracts and writes the manifest. Every sent transaction is recorded in the state
 * file before it is awaited, and a re-run resumes from that file: it never sends a second deployment
 * transaction for a step that already has one, and it refuses to overwrite an existing manifest.
 */
export async function runDeploy(o: DeployOptions): Promise<DeploymentManifest | null> {
  const log = o.log ?? (() => undefined);
  const { base, unichain, lasna } = o.chains;

  /* ------------------------------------------------------------------------------ preflight */
  if (existsSync(o.manifestPath)) {
    throw new Error(
      `${o.manifestPath} already exists. A deployment is final: refusing to replace it. Move it aside deliberately to start a new one.`,
    );
  }
  for (const c of [base, unichain, lasna]) {
    const id = await c.pub.getChainId();
    if (id !== c.chainId)
      throw new Error(`${c.name}: RPC reports chain ${id}, expected ${c.chainId}`);
  }
  for (const [c, def] of [
    [base, PAYMENT_CHAINS[0]],
    [unichain, PAYMENT_CHAINS[1]],
  ] as const) {
    const [symbol, decimals] = await Promise.all([
      c.pub.readContract({ address: def.usdc, abi: erc20Abi, functionName: "symbol" }),
      c.pub.readContract({ address: def.usdc, abi: erc20Abi, functionName: "decimals" }),
    ]);
    if (symbol !== "USDC" || decimals !== 6)
      throw new Error(`${c.name}: token ${def.usdc} is not 6-decimal USDC (${symbol}/${decimals})`);
    const proxyCode = await c.pub.getCode({ address: def.callbackProxy });
    if (!proxyCode || proxyCode === "0x")
      throw new Error(`${c.name}: no code at callback proxy ${def.callbackProxy}`);
  }
  const sysCode = await lasna.pub.getCode({ address: LASNA.systemContract });
  if (!sysCode || sysCode === "0x") throw new Error("Lasna: no code at the system contract");

  const balances = {
    lasna: await lasna.pub.getBalance({ address: o.deployer.address }),
    base: await base.pub.getBalance({ address: o.deployer.address }),
    unichain: await unichain.pub.getBalance({ address: o.deployer.address }),
  };
  log(
    `deployer ${o.deployer.address}: Lasna ${balances.lasna} wei, Base ${balances.base} wei, Unichain ${balances.unichain} wei`,
  );
  const need = { lasna: o.fund.lreact, base: o.fund.escrowNative, unichain: o.fund.escrowNative };
  for (const k of ["lasna", "base", "unichain"] as const) {
    if (balances[k] < need[k])
      throw new Error(
        `deployer has ${balances[k]} wei on ${k}, needs at least ${need[k]} for funding plus gas`,
      );
  }
  if (o.dryRun) {
    log("dry run: preflight passed, no transaction sent");
    return null;
  }

  /* ----------------------------------------------------------------------------------- state */
  let state: DeployState;
  if (existsSync(o.statePath)) {
    state = JSON.parse(readFileSync(o.statePath, "utf8")) as DeployState;
    log(`resuming deployment ${state.deploymentId}`);
  } else {
    state = { deploymentId: `${o.kind}-${Date.now()}`, createdAt: NOW(), steps: {} };
    atomicWrite(o.statePath, JSON.stringify(state, null, 2));
  }
  const save = () => atomicWrite(o.statePath, JSON.stringify(state, null, 2));

  async function awaitReceipt(c: DeployChain, hash: Hex) {
    const r = await c.pub.waitForTransactionReceipt({
      hash,
      timeout: 180_000,
      pollingInterval: 1500,
    });
    if (r.status !== "success") throw new Error(`transaction ${hash} reverted on ${c.name}`);
    return r;
  }

  interface Req {
    to?: Address;
    data?: Hex;
    value?: bigint;
  }

  /**
   * Runs one transaction step exactly once. The transaction is signed locally first, so its hash is
   * known and persisted together with the raw bytes before anything is broadcast. After a crash the same
   * signed transaction is rebroadcast (a no-op if it already mined); a second, different send is never made.
   */
  async function step(
    name: string,
    c: DeployChain,
    req: Req,
    isDeploy = false,
  ): Promise<StepState> {
    const s = (state.steps[name] ??= {});
    if (s.done) return s;
    if (!s.raw) {
      const wallet = c.wallet(o.deployer);
      const prepared = await wallet.prepareTransactionRequest({
        account: o.deployer,
        chain: wallet.chain,
        ...req,
      } as never);
      // Some RPC endpoints (Lasna) reject a transaction whose gas limit times maxFeePerGas exceeds 1 native
      // token. Keep the worst-case fee under that cap.
      const p = prepared as { gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };
      if (p.gas && p.maxFeePerGas) {
        const cap = 950_000_000_000_000_000n / p.gas;
        if (p.maxFeePerGas > cap) {
          p.maxFeePerGas = cap;
          if (p.maxPriorityFeePerGas && p.maxPriorityFeePerGas > cap) p.maxPriorityFeePerGas = cap;
        }
      }
      s.raw = await o.deployer.signTransaction!({
        ...(prepared as object),
        type: "eip1559",
      } as never);
      s.tx = keccak256(s.raw);
      save();
      log(`${name}: signed ${s.tx}`);
    } else {
      log(`${name}: resuming with signed transaction ${s.tx}`);
    }
    const known = await c.pub.getTransactionReceipt({ hash: s.tx! }).catch(() => null);
    if (!known) {
      try {
        await c.pub.sendRawTransaction({ serializedTransaction: s.raw });
        log(`${name}: broadcast`);
      } catch (e) {
        // "already known" or "nonce too low" can mean it was mined meanwhile; the receipt decides.
        const again = await c.pub.getTransactionReceipt({ hash: s.tx! }).catch(() => null);
        if (!again) {
          const pending = await c.pub.getTransaction({ hash: s.tx! }).catch(() => null);
          if (!pending) throw e;
        }
      }
    }
    const r = await awaitReceipt(c, s.tx!);
    s.block = Number(r.blockNumber);
    s.blockHash = r.blockHash;
    if (isDeploy) s.address = getAddress(r.contractAddress!);
    s.done = true;
    save();
    log(`${name}: confirmed in block ${s.block}${s.address ? ` at ${s.address}` : ""}`);
    return s;
  }

  const coordArt = artifact(o.artifactsDir, "InvoiceCoordinator", "InvoiceCoordinator");
  const escArt = artifact(o.artifactsDir, "InvoiceEscrow", "InvoiceEscrow");
  const cronTopic = CRON_TOPICS[o.params.cron];

  /* ---------------------------------------------------------------------- 1. coordinator (Lasna) */
  const coordData = encodeDeployData({
    abi: coordArt.abi,
    bytecode: coordArt.bytecode,
    args: [
      o.deployer.address,
      o.operator,
      {
        baseChainId: BigInt(PAYMENT_CHAINS[0].id),
        unichainChainId: BigInt(PAYMENT_CHAINS[1].id),
        minDuration: BigInt(o.params.minDurationSeconds),
        maxDuration: BigInt(o.params.maxDurationSeconds),
        maxActiveInvoices: o.params.maxActiveInvoices,
        maxRegistrationsPerDay: o.params.maxRegistrationsPerDay,
        cronTopic: BigInt(cronTopic),
      },
    ],
  });
  const coord = await step("coordinator", lasna, { data: coordData }, true);
  const coordinator = coord.address!;

  /* ----------------------------------------------------- 2. escrows, bound to the coordinator */
  const escrowData = (def: (typeof PAYMENT_CHAINS)[number]) =>
    encodeDeployData({
      abi: escArt.abi,
      bytecode: escArt.bytecode,
      args: [
        def.callbackProxy,
        coordinator,
        def.usdc,
        o.limits.maxLiabilityRaw,
        o.limits.maxDepositsPerInvoice,
      ],
    });
  const escBase = await step("escrowBase", base, { data: escrowData(PAYMENT_CHAINS[0]) }, true);
  const escUni = await step(
    "escrowUnichain",
    unichain,
    { data: escrowData(PAYMENT_CHAINS[1]) },
    true,
  );

  /* ---------------------------------------------- 3. registry (once) then freeze + subscriptions */
  const { encodeFunctionData } = await import("viem");
  const coordCall = (name: string, functionName: string, args: unknown[]) =>
    step(name, lasna, {
      to: coordinator,
      data: encodeFunctionData({ abi: coordArt.abi, functionName, args } as never),
    });
  const configure = await coordCall("configureRegistry", "configureRegistry", [
    escBase.address,
    escUni.address,
    PAYMENT_CHAINS[0].usdc,
    PAYMENT_CHAINS[1].usdc,
  ]);
  const freeze = await coordCall("freezeRegistryAndSubscribe", "freezeRegistryAndSubscribe", []);

  /* ------------------------------------- 3b. callback gas limits (only where the default differs) */
  for (const [key, kind] of Object.entries(CALLBACK_GAS_KIND) as [
    keyof typeof CALLBACK_GAS_KIND,
    number,
  ][]) {
    const want = BigInt(o.gasProfile[key]);
    const name = `callbackGas.${key}`;
    if (!state.steps[name]) {
      const have = (await lasna.pub.readContract({
        address: coordinator,
        abi: coordArt.abi,
        functionName: "callbackGas",
        args: [BigInt(kind)],
      })) as bigint;
      if (have === want) continue;
    }
    await coordCall(name, "setCallbackGas", [kind, want]);
  }

  /* --------------------------------------------------------------------- 4. fund (native only) */
  const fundStep = (
    name: string,
    c: DeployChain,
    service: Address,
    target: Address,
    amount: bigint,
  ) =>
    o.fund.method === "depositTo"
      ? step(name, c, {
          to: service,
          value: amount,
          data: encodeFunctionData({ abi: payableAbi, functionName: "depositTo", args: [target] }),
        })
      : step(name, c, { to: target, value: amount });
  if (o.fund.lreact > 0n)
    await fundStep("fundCoordinator", lasna, LASNA.systemContract, coordinator, o.fund.lreact);
  if (o.fund.escrowNative > 0n) {
    await fundStep(
      "fundEscrowBase",
      base,
      PAYMENT_CHAINS[0].callbackProxy,
      escBase.address!,
      o.fund.escrowNative,
    );
    await fundStep(
      "fundEscrowUnichain",
      unichain,
      PAYMENT_CHAINS[1].callbackProxy,
      escUni.address!,
      o.fund.escrowNative,
    );
  }

  /* ------------------------------------------------------------------------- 5. manifest */
  const codeHash = async (c: DeployChain, a: Address) =>
    keccak256((await c.pub.getCode({ address: a }))!);
  const rec = async (c: DeployChain, s: StepState) => ({
    address: s.address!,
    deployTx: s.tx!,
    deployBlock: s.block!,
    deployBlockHash: s.blockHash!,
    deployedAt: NOW(),
    runtimeCodeHash: await codeHash(c, s.address!),
    verification: {
      status: "unverified" as const,
      verifier: null,
      url: null,
      checkedAt: NOW(),
      note: "Run pnpm contracts:verify to submit and record source verification.",
    },
  });
  const chainRec = async (
    c: DeployChain,
    def: (typeof PAYMENT_CHAINS)[number],
    s: StepState,
    publicRef: string,
  ) => ({
    chainId: def.id as number,
    name: def.name,
    rpcPublicRef: publicRef,
    explorer: def.explorer,
    nativeSymbol: def.nativeSymbol,
    callbackProxy: def.callbackProxy,
    token: { address: def.usdc, symbol: "USDC" as const, decimals: 6 as const },
    escrow: await rec(c, s),
    limits: {
      maxLiabilityRaw: o.limits.maxLiabilityRaw.toString(),
      maxDepositsPerInvoice: o.limits.maxDepositsPerInvoice,
    },
  });
  const manifest = parseManifest({
    schemaVersion: 1,
    kind: o.kind,
    environment: "testnet",
    deploymentId: state.deploymentId,
    generatedAt: NOW(),
    sourceCommit: o.commit,
    abiVersion: "tallyback-v1",
    compiler: { solc: "0.8.29", evmVersion: "cancun", optimizerRuns: 200, viaIR: true },
    owner: o.deployer.address,
    operator: o.operator,
    lasna: {
      chainId: LASNA_ID,
      name: LASNA.name,
      rpcPublicRef: o.rpcPublicRefs.lasna,
      explorer: LASNA.explorer,
      systemContract: LASNA.systemContract,
      coordinator: await rec(lasna, coord),
      registry: { configureTx: configure.tx!, freezeTx: freeze.tx!, frozenAtBlock: freeze.block! },
      cron: { emitter: LASNA.cronEmitter, topic0: cronTopic, interval: o.params.cron },
      limits: {
        minDurationSeconds: o.params.minDurationSeconds,
        maxDurationSeconds: o.params.maxDurationSeconds,
        maxActiveInvoices: o.params.maxActiveInvoices,
        maxRegistrationsPerDay: o.params.maxRegistrationsPerDay,
      },
    },
    base: await chainRec(base, PAYMENT_CHAINS[0], escBase, o.rpcPublicRefs.base),
    unichain: await chainRec(unichain, PAYMENT_CHAINS[1], escUni, o.rpcPublicRefs.unichain),
    gasProfile: {
      ...o.gasProfile,
      measuredAt: null,
      note: "Applied on chain at deploy. Each limit is measured escrow gas x1.5 plus the ~178k callback proxy overhead.",
    },
    funding: {
      initialCoordinatorLReact: o.fund.lreact.toString(),
      initialEscrowNativeBase: o.fund.escrowNative.toString(),
      initialEscrowNativeUnichain: o.fund.escrowNative.toString(),
    },
  });
  atomicWrite(o.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  log(`manifest written to ${o.manifestPath}`);
  return manifest;
}
