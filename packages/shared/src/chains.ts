import type { Address } from "viem";

/** Chain identifiers used by the protocol. Testnets only; mainnet ids are intentionally absent. */
export const BASE_SEPOLIA_ID = 84532 as const;
export const UNICHAIN_SEPOLIA_ID = 1301 as const;
export const LASNA_ID = 5318007 as const;

export type PaymentChainId = typeof BASE_SEPOLIA_ID | typeof UNICHAIN_SEPOLIA_ID;
export type ChainKey = "base" | "unichain";

export interface PaymentChain {
  id: PaymentChainId;
  key: ChainKey;
  /** Index in the coordinator registry and bit position in `chainMask`. */
  index: 0 | 1;
  name: string;
  shortName: string;
  nativeSymbol: string;
  explorer: string;
  /** Official Circle test USDC (verified on-chain: symbol USDC, 6 decimals). */
  usdc: Address;
  /** Reactive callback proxy (docs: dev.reactive.network/origins-and-destinations). */
  callbackProxy: Address;
  publicRpc: string;
}

export const PAYMENT_CHAINS: readonly [PaymentChain, PaymentChain] = [
  {
    id: BASE_SEPOLIA_ID,
    key: "base",
    index: 0,
    name: "Base Sepolia",
    shortName: "Base",
    nativeSymbol: "ETH",
    explorer: "https://sepolia.basescan.org",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    callbackProxy: "0x476F44b11F5C942c58f4c8E3d0300E5710743585",
    publicRpc: "https://sepolia.base.org",
  },
  {
    id: UNICHAIN_SEPOLIA_ID,
    key: "unichain",
    index: 1,
    name: "Unichain Sepolia",
    shortName: "Unichain",
    nativeSymbol: "ETH",
    explorer: "https://sepolia.uniscan.xyz",
    usdc: "0x31d0220469e10c4E71834a79b1f276d740d3768F",
    callbackProxy: "0x775c9B990ADe401060B78D0e98684eEf8d2466C1",
    publicRpc: "https://sepolia.unichain.org",
  },
] as const;

export const LASNA = {
  id: LASNA_ID,
  name: "Reactive Lasna",
  shortName: "Lasna",
  nativeSymbol: "lREACT",
  explorer: "https://lasna.reactscan.net",
  systemContract: "0x8888888888888888888888888888888888888888" as Address,
  publicRpc: "https://lasna-rpc.rnk.dev/",
  /** Legacy system address that emits Cron events (docs: reactive-contracts, Cron). */
  cronEmitter: "0x0000000000000000000000000000000000fffFfF" as Address,
} as const;

export const CRON_TOPICS = {
  cron10: "0x04463f7c1651e6b9774d7f85c85bb94654e3c46ca79b0c16fb16d4183307b687",
  cron100: "0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70",
  cron1000: "0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4",
} as const;

/**
 * Callback gas limit per operation kind, in the coordinator's `OpKind` order. The relayer sends each
 * delivery with this limit as the whole transaction gas and the callback proxy keeps about 178k of it, so
 * each value is the escrow's measured execution gas x1.5 plus that overhead (packages/contracts
 * test/unit/CallbackGas.t.sol). These equal the coordinator constructor defaults.
 */
export const CALLBACK_GAS = {
  prepare: 550_000,
  open: 400_000,
  close: 450_000,
  release: 600_000,
  refund: 550_000,
  pauseIntake: 350_000,
} as const;

/** `OpKind` enum index of each callback gas key. */
export const CALLBACK_GAS_KIND = {
  prepare: 1,
  open: 2,
  close: 3,
  release: 4,
  refund: 5,
  pauseIntake: 6,
} as const;

/** Verified official links shown during onboarding. */
export const FAUCETS = {
  circleUsdc: "https://faucet.circle.com/",
  lasnaDocs: "https://dev.reactive.network/reactive-mainnet",
  /** Faucet contract that mints lREACT for Base Sepolia ETH (docs: 1 ETH -> 100 lREACT). */
  lasnaFaucetOnBase: "0x2afaFD298b23b62760711756088F75B7409f5967" as Address,
  /** The same faucet on Ethereum Sepolia (code checked for `request(address)` on 2026-12-05). */
  lasnaFaucetOnSepolia: "0x9b9BB25f1A81078C544C829c5EB7822d747Cf434" as Address,
} as const;

export function paymentChainById(id: number): PaymentChain | undefined {
  return PAYMENT_CHAINS.find((c) => c.id === id);
}

export function chainMaskOf(ids: readonly number[]): number {
  let mask = 0;
  for (const id of ids) {
    const c = paymentChainById(id);
    if (!c) throw new Error(`Unsupported chain ${id}`);
    mask |= 1 << c.index;
  }
  return mask;
}

export function chainsInMask(mask: number): PaymentChain[] {
  return PAYMENT_CHAINS.filter((c) => (mask & (1 << c.index)) !== 0);
}

export function explorerTxUrl(chainId: number, hash: string): string {
  const base = explorerBase(chainId);
  return `${base}/tx/${hash}`;
}

export function explorerAddressUrl(chainId: number, address: string): string {
  return `${explorerBase(chainId)}/address/${address}`;
}

export function explorerBase(chainId: number): string {
  if (chainId === LASNA_ID) return LASNA.explorer;
  const c = paymentChainById(chainId);
  if (!c) throw new Error(`Unknown chain ${chainId}`);
  return c.explorer;
}

export function chainLabel(chainId: number): string {
  if (chainId === LASNA_ID) return LASNA.name;
  return paymentChainById(chainId)?.name ?? `Chain ${chainId}`;
}
