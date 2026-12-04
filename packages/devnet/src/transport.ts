import { type Address, type Hex, decodeAbiParameters, hexToBigInt, parseAbiItem } from "viem";
import {
  DEPOSIT_RECEIVED_TOPIC,
  LASNA,
  LASNA_ID,
  OPERATION_APPLIED_TOPIC,
  PAYMENT_CHAINS,
} from "@tallyback/shared";
import { artifacts } from "./artifacts";
import type { Devnet } from "./devnet";

const callbackRequestEvent = parseAbiItem(
  "event CallbackRequest(uint256 indexed chainId, address indexed sender, address indexed recipient, uint8 version, bytes configuration)",
);

export interface PendingObservation {
  chainId: number;
  txHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  address: Address;
  topics: readonly Hex[];
  data: Hex;
  kind: "DepositReceived" | "OperationApplied";
  done: boolean;
  error?: string;
}

export interface PendingCallback {
  requestTx: Hex;
  destinationChainId: number;
  recipient: Address;
  sender: Address;
  payload: Hex;
  gasLimit: bigint;
  done: boolean;
  ok?: boolean;
  error?: string;
}

export interface TransportOptions {
  pollMs?: number;
  /** When true, nothing is observed or delivered until released (manual ordering in tests). */
  manual?: boolean;
}

/**
 * Dev-only stand-in for the Reactive network: observes escrow events and calls `react` as the system
 * contract, and delivers requested callbacks through the callback proxy double. Tests can hold, order or
 * drop work to reproduce races. It never runs against the live networks.
 */
export class Transport {
  readonly observations: PendingObservation[] = [];
  readonly callbacks: PendingCallback[] = [];
  /** Hold observation processing (events are still captured). */
  holdObserve = false;
  /** Hold callback delivery (requests are still captured). */
  holdDeliver = false;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private cursor: Record<number, bigint> = {};
  private cbCursor = 0n;
  private stopped = false;
  private lastActivity = Date.now();

  constructor(
    private readonly dn: Devnet,
    private readonly opts: TransportOptions = {},
  ) {
    this.holdObserve = opts.manual ?? false;
    this.holdDeliver = opts.manual ?? false;
  }

  async start(): Promise<void> {
    for (const id of [PAYMENT_CHAINS[0].id, PAYMENT_CHAINS[1].id, LASNA_ID]) {
      this.cursor[id] = (await this.dn.chainOf(id).pub.getBlockNumber()) + 1n;
    }
    this.cbCursor = this.cursor[LASNA_ID]!;
    await this.impersonateSystem();
    this.timer = setInterval(() => {
      if (!this.busy) void this.tick();
    }, this.opts.pollMs ?? 120);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    while (this.busy) await new Promise((r) => setTimeout(r, 20));
  }

  private async impersonateSystem(): Promise<void> {
    const lasna = this.dn.lasna;
    for (const method of ["anvil_impersonateAccount"] as const) {
      await fetch(lasna.rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [LASNA.systemContract] }),
      });
    }
    await fetch(lasna.rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "anvil_setBalance",
        params: [LASNA.systemContract, "0x56bc75e2d63100000"],
      }),
    });
  }

  /** Last error swallowed by a cycle (transient RPC problems are retried). */
  lastError: string | null = null;
  private chain: Promise<void> = Promise.resolve();

  /**
   * Captures new escrow events and callback requests; processes them unless held. Calls are serialised:
   * a caller always gets a complete cycle that started after it asked.
   */
  tick(): Promise<void> {
    const run = this.chain.then(async () => {
      if (this.stopped) return;
      this.busy = true;
      try {
        await this.capture();
        if (!this.holdObserve) await this.observeAll();
        if (!this.holdDeliver) await this.deliverAll();
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
      } finally {
        this.busy = false;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async capture(): Promise<void> {
    const m = this.dn.manifest;
    for (const [chainId, escrow] of [
      [PAYMENT_CHAINS[0].id, m.base.escrow.address],
      [PAYMENT_CHAINS[1].id, m.unichain.escrow.address],
    ] as const) {
      const c = this.dn.chainOf(chainId);
      const latest = await c.pub.getBlockNumber();
      const from = this.cursor[chainId]!;
      if (latest < from) continue;
      const logs = await c.pub.getLogs({
        address: escrow as Address,
        fromBlock: from,
        toBlock: latest,
      });
      for (const l of logs) {
        const t0 = l.topics[0];
        const kind =
          t0 === DEPOSIT_RECEIVED_TOPIC
            ? "DepositReceived"
            : t0 === OPERATION_APPLIED_TOPIC
              ? "OperationApplied"
              : null;
        if (!kind) continue;
        this.observations.push({
          chainId,
          txHash: l.transactionHash,
          blockNumber: l.blockNumber,
          blockHash: l.blockHash,
          logIndex: l.logIndex,
          address: l.address,
          topics: l.topics as Hex[],
          data: l.data,
          kind,
          done: false,
        });
        this.lastActivity = Date.now();
      }
      this.cursor[chainId] = latest + 1n;
    }
    const lasna = this.dn.lasna;
    const latest = await lasna.pub.getBlockNumber();
    if (latest >= this.cbCursor) {
      const logs = await lasna.pub.getLogs({
        address: LASNA.systemContract,
        event: callbackRequestEvent,
        fromBlock: this.cbCursor,
        toBlock: latest,
      });
      for (const l of logs) {
        const [cfg] = decodeAbiParameters(
          [
            {
              type: "tuple",
              components: [
                { name: "chainId", type: "uint256" },
                { name: "recipient", type: "address" },
                { name: "gasLimit", type: "uint64" },
                { name: "payload", type: "bytes" },
              ],
            },
          ],
          l.args.configuration as Hex,
        );
        this.callbacks.push({
          requestTx: l.transactionHash,
          destinationChainId: Number(cfg.chainId),
          recipient: cfg.recipient,
          sender: l.args.sender as Address,
          payload: cfg.payload,
          gasLimit: cfg.gasLimit,
          done: false,
        });
        this.lastActivity = Date.now();
      }
      this.cbCursor = latest + 1n;
    }
  }

  pendingObservations(): PendingObservation[] {
    return this.observations.filter((o) => !o.done);
  }

  pendingCallbacks(): PendingCallback[] {
    return this.callbacks.filter((c) => !c.done);
  }

  /** Observe one captured event (as the system contract calling `react`). */
  async observe(o: PendingObservation): Promise<void> {
    const lasna = this.dn.lasna;
    const art = artifacts.coordinator();
    const topic = (i: number) => (o.topics[i] ? hexToBigInt(o.topics[i]!) : 0n);
    try {
      const hash = await lasna.wallet.writeContract({
        account: LASNA.systemContract,
        chain: lasna.wallet.chain,
        address: this.dn.manifest.lasna.coordinator.address as Address,
        abi: art.abi,
        functionName: "react",
        args: [
          {
            chainId: BigInt(o.chainId),
            contractAddress: o.address,
            topic0: topic(0),
            topic1: topic(1),
            topic2: topic(2),
            topic3: topic(3),
            data: o.data,
            blockNumber: o.blockNumber,
            opCode: BigInt(o.topics.length),
            blockHash: hexToBigInt(o.blockHash),
            txHash: hexToBigInt(o.txHash),
            logIndex: BigInt(o.logIndex),
          },
        ],
        gas: 12_000_000n,
      });
      const r = await lasna.pub.waitForTransactionReceipt({ hash });
      if (r.status !== "success") o.error = "react reverted";
    } catch (e) {
      o.error = e instanceof Error ? e.message.slice(0, 200) : String(e);
    }
    o.done = true;
    this.lastActivity = Date.now();
  }

  async observeAll(): Promise<void> {
    for (const o of this.pendingObservations()) await this.observe(o);
  }

  /**
   * Delivers one requested callback through the destination chain's proxy double, under the same gas
   * constraint as the live proxy (the callback gas limit minus the proxy's own overhead).
   */
  async deliver(cb: PendingCallback): Promise<void> {
    const c = this.dn.chainOf(cb.destinationChainId);
    const def = PAYMENT_CHAINS.find((x) => x.id === cb.destinationChainId)!;
    const proxy = artifacts.proxy();
    try {
      const sim = await c.pub.simulateContract({
        account: this.dn.accounts.relayer,
        address: def.callbackProxy,
        abi: proxy.abi,
        functionName: "deliverMetered",
        args: [cb.recipient, cb.sender, cb.payload, cb.gasLimit],
      });
      const ok = sim.result[0];
      const hash = await c.wallet.writeContract({
        account: this.dn.accounts.relayer,
        chain: c.wallet.chain,
        address: def.callbackProxy,
        abi: proxy.abi,
        functionName: "deliverMetered",
        args: [cb.recipient, cb.sender, cb.payload, cb.gasLimit],
        gas: 8_000_000n,
      });
      await c.pub.waitForTransactionReceipt({ hash });
      cb.ok = ok;
      if (!ok) cb.error = "callback reverted at destination";
    } catch (e) {
      cb.ok = false;
      cb.error = e instanceof Error ? e.message.slice(0, 200) : String(e);
    }
    cb.done = true;
    this.lastActivity = Date.now();
  }

  async deliverAll(): Promise<void> {
    for (const cb of this.pendingCallbacks()) await this.deliver(cb);
  }

  /** One cron wakeup, as the network would emit it. */
  cron(): Promise<void> {
    // Cron and the observer send from the same impersonated system account. Queue both
    // on the same chain so simultaneous polling cannot reuse a transaction nonce.
    const run = this.chain.then(async () => {
      if (this.stopped) return;
      this.busy = true;
      try {
        await this.sendCron();
      } finally {
        this.busy = false;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async sendCron(): Promise<void> {
    const lasna = this.dn.lasna;
    const art = artifacts.coordinator();
    const topic = BigInt(this.dn.manifest.lasna.cron.topic0);
    const hash = await lasna.wallet.writeContract({
      account: LASNA.systemContract,
      chain: lasna.wallet.chain,
      address: this.dn.manifest.lasna.coordinator.address as Address,
      abi: art.abi,
      functionName: "react",
      args: [
        {
          chainId: BigInt(LASNA_ID),
          contractAddress: LASNA.cronEmitter,
          topic0: topic,
          topic1: 0n,
          topic2: 0n,
          topic3: 0n,
          data: "0x",
          blockNumber: 0n,
          opCode: 1n,
          blockHash: 0n,
          txHash: 0n,
          logIndex: 0n,
        },
      ],
      gas: 12_000_000n,
    });
    await lasna.pub.waitForTransactionReceipt({ hash });
  }

  /**
   * Waits until captured work is processed and nothing new appears. Runs cron ticks while waiting so
   * lazily created operations are dispatched, like the live network's cron.
   */
  async settle(opts: { timeoutMs?: number; quietMs?: number; cron?: boolean } = {}): Promise<void> {
    const timeout = opts.timeoutMs ?? 30_000;
    const quiet = opts.quietMs ?? 600;
    const deadline = Date.now() + timeout;
    let lastCron = 0;
    for (;;) {
      await this.tick();
      const idle = this.pendingObservations().length === 0 && this.pendingCallbacks().length === 0;
      if (opts.cron !== false && Date.now() - lastCron > 400) {
        lastCron = Date.now();
        try {
          await this.cron();
        } catch {
          /* ignore */
        }
      }
      if (idle && Date.now() - this.lastActivity > quiet) return;
      if (Date.now() > deadline) throw new Error("transport did not settle in time");
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}
