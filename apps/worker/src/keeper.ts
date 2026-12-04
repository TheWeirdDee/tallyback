import {
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { invoiceCoordinatorAbi } from "@tallyback/shared/abi";

/**
 * Keeper: a cheap stand-in for the coordinator's cron wakeup.
 *
 * Cron on Lasna bills every tick (about 0.6 lREACT an hour on Cron100 with nothing to do). The keeper
 * instead measures, for free, how much gas `processDue` would really use right now, and sends a
 * transaction only when that shows due work: expiring an invoice, starting a close or re-dispatching a
 * retry. An idle deployment therefore spends nothing.
 *
 * Why a probe and not eth_estimateGas: `processDue` loops only while `gasleft() > GAS_RESERVE`, so a gas
 * estimate finds a limit at which the loop does nothing and always "succeeds". The keeper instead runs an
 * eth_call against a small probe contract injected with a state override (never deployed). The probe calls
 * `processDue` with 2.5M gas and returns the gas it used. `processDue(0)` never enters the loop and gives the
 * fixed overhead; work is due when `processDue(8)` uses clearly more.
 *
 * Probe source (solc 0.8.28, optimizer 200 runs, EVM cancun), runtime bytecode in PROBE_CODE:
 *
 *   contract DueProbe {
 *     function probe(address coordinator, uint16 maxJobs) external returns (uint256 used) {
 *       uint256 g = gasleft();
 *       (bool ok,) = coordinator.call{gas: 2_500_000}(abi.encodeWithSignature("processDue(uint16)", maxJobs));
 *       used = g - gasleft();
 *       require(ok, "processDue reverted");
 *     }
 *   }
 *
 * `processDue` is public and permissionless, so the keeper wallet holds no privileges: it only pays gas.
 * The coordinator enforces every rule (deadlines, retry backoff, attempt caps) itself.
 */

export const PROBE_CODE: Hex =
  "0x608060405234801561000f575f5ffd5b5060043610610029575f3560e01c8063d956dbe41461002d575b5f5ffd5b61004061003b36600461014e565b610052565b60405190815260200160405180910390f35b5f5f5a60405161ffff851660248201529091505f906001600160a01b03861690622625a09060440160408051601f198184030181529181526020820180516001600160e01b031663310a5de160e21b179052516100af9190610196565b5f604051808303815f8787f1925050503d805f81146100e9576040519150601f19603f3d011682016040523d82523d5f602084013e6100ee565b606091505b505090505a6100fd90836101ac565b9250806101465760405162461bcd60e51b81526020600482015260136024820152721c1c9bd8d95cdcd11d59481c995d995c9d1959606a1b604482015260640160405180910390fd5b505092915050565b5f5f6040838503121561015f575f5ffd5b82356001600160a01b0381168114610175575f5ffd5b9150602083013561ffff8116811461018b575f5ffd5b809150509250929050565b5f82518060208501845e5f920191825250919050565b818103818111156101cb57634e487b7160e01b5f52601160045260245ffd5b9291505056fea2646970667358221220d97d675c22df4e1c07a6ce8132993f112f72c002e2e560329b4fc5a8d4f719b564736f6c634300081c0033";
const PROBE_ADDRESS: Address = "0x00000000000000000000000000000000d0e9b0be";
const probeAbi = parseAbi([
  "function probe(address coordinator, uint16 maxJobs) returns (uint256)",
]);
/** Gas above the processDue(0) baseline that counts as due work. Measured on Lasna: the baseline is about
 * 12k, peeking two non-empty queues with nothing due adds about 18k, and real work adds 85k or more. */
export const DUE_MARGIN = 40_000n;
/** Jobs per call. The coordinator caps this at PROCESS_DUE_CAP (8). */
export const JOBS_PER_CALL = 8;
/** The coordinator stops its loop unless this much gas is left; the transaction must carry it on top. */
const GAS_RESERVE = 350_000n;
/** The Lasna RPC refuses a transaction whose gas limit times maxFeePerGas exceeds 1 lREACT. */
const MAX_TX_COST_WEI = 950_000_000_000_000_000n;

/** Gas `processDue(maxJobs)` would use right now, measured by eth_call with an injected probe. */
export async function probeProcessDue(
  pub: PublicClient,
  coordinator: Address,
  maxJobs: number,
): Promise<bigint> {
  const r = await pub.call({
    to: PROBE_ADDRESS,
    data: encodeFunctionData({
      abi: probeAbi,
      functionName: "probe",
      args: [coordinator, maxJobs],
    }),
    gas: 5_000_000n,
    stateOverride: [{ address: PROBE_ADDRESS, code: PROBE_CODE }],
  });
  return decodeFunctionResult({ abi: probeAbi, functionName: "probe", data: r.data ?? "0x" });
}

export interface KeeperStatus {
  address: Address;
  lastCheckAt: number | null;
  lastRunAt: number | null;
  lastTx: string | null;
  lastError: string | null;
  balanceWei: string | null;
  sentLastHour: number;
}

export type TickResult = "idle" | "cron" | "sent" | "low-balance" | "rate-limited" | "failed";

export interface KeeperDeps {
  pub: PublicClient;
  wallet: WalletClient;
  account: Account;
  coordinator: Address;
  maxTxPerHour: number;
  minBalanceWei: bigint;
  log: { info(o: object, m: string): void; warn(o: object, m: string): void };
  now?: () => number;
}

export function createKeeper(d: KeeperDeps) {
  const now = d.now ?? Date.now;
  const sent: number[] = [];
  const status: KeeperStatus = {
    address: d.account.address,
    lastCheckAt: null,
    lastRunAt: null,
    lastTx: null,
    lastError: null,
    balanceWei: null,
    sentLastHour: 0,
  };
  const dataFor = (jobs: number) =>
    encodeFunctionData({ abi: invoiceCoordinatorAbi, functionName: "processDue", args: [jobs] });

  async function tick(): Promise<TickResult> {
    status.lastCheckAt = now();
    while (sent.length && now() - sent[0]! > 3_600_000) sent.shift();
    status.sentLastHour = sent.length;
    try {
      const cron = (await d.pub.readContract({
        address: d.coordinator,
        abi: invoiceCoordinatorAbi,
        functionName: "cronEnabled",
      })) as boolean;
      if (cron) return "cron";

      const [base, full] = await Promise.all([
        probeProcessDue(d.pub, d.coordinator, 0),
        probeProcessDue(d.pub, d.coordinator, JOBS_PER_CALL),
      ]);
      if (full <= base + DUE_MARGIN) return "idle";

      if (sent.length >= d.maxTxPerHour) return "rate-limited";

      const fees = await d.pub.estimateFeesPerGas();
      // The node requires gas limit x max fee to be available, although far less is spent. When the
      // wallet is short, take a smaller bite of the queue (fewer jobs per call) rather than stall.
      const balance = await d.pub.getBalance({ address: d.account.address });
      status.balanceWei = balance.toString();
      const plan = (probed: bigint) => {
        const gas = (probed * 12n) / 10n + GAS_RESERVE + 100_000n;
        const cap = MAX_TX_COST_WEI / gas;
        const maxFeePerGas = fees.maxFeePerGas > cap ? cap : fees.maxFeePerGas;
        const cost = gas * maxFeePerGas;
        return { gas, maxFeePerGas, needed: cost > d.minBalanceWei ? cost : d.minBalanceWei };
      };
      let jobs = JOBS_PER_CALL;
      let estimate = full;
      let p = plan(full);
      for (const smaller of [2, 1]) {
        if (balance >= p.needed) break;
        jobs = smaller;
        estimate = await probeProcessDue(d.pub, d.coordinator, smaller);
        p = plan(estimate);
      }
      const { gas, maxFeePerGas, needed } = p;
      const maxPriorityFeePerGas =
        fees.maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : fees.maxPriorityFeePerGas;
      if (balance < needed) {
        status.lastError = `work is due but the keeper holds ${balance} wei and needs ${needed} wei available`;
        d.log.warn(
          {
            keeper: d.account.address,
            balanceWei: balance.toString(),
            neededWei: needed.toString(),
          },
          "keeper has work due but cannot pay for the call; fund it",
        );
        return "low-balance";
      }
      const hash = await d.wallet.sendTransaction({
        account: d.account,
        chain: d.wallet.chain,
        to: d.coordinator,
        data: dataFor(jobs),
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
      });
      sent.push(now());
      status.sentLastHour = sent.length;
      status.lastTx = hash;
      const receipt = await d.pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (receipt.status !== "success") throw new Error(`processDue reverted in ${hash}`);
      // The receipt includes the 21k intrinsic cost; real work is the probed amount. Far less means the
      // call did nothing (for example another caller got there first); stop draining rather than loop.
      if (receipt.gasUsed < estimate / 2n)
        throw new Error(`processDue in ${hash} used ${receipt.gasUsed} gas, probed ${estimate}`);
      status.lastRunAt = now();
      status.lastError = null;
      status.balanceWei = (await d.pub.getBalance({ address: d.account.address })).toString();
      d.log.info(
        { tx: hash, jobs, probed: estimate.toString(), gasUsed: receipt.gasUsed.toString() },
        "keeper processed due coordinator work",
      );
      return "sent";
    } catch (e) {
      status.lastError = e instanceof Error ? e.message.split("\n")[0]!.slice(0, 200) : String(e);
      d.log.warn({ err: status.lastError }, "keeper tick failed");
      return "failed";
    }
  }

  return { status, tick };
}
