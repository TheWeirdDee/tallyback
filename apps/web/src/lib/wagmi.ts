import { createConfig, http } from "wagmi";
import { injected, walletConnect } from "wagmi/connectors";
import { defineChain } from "viem";
import {
  BASE_SEPOLIA_ID,
  LASNA,
  LASNA_ID,
  PAYMENT_CHAINS,
  UNICHAIN_SEPOLIA_ID,
} from "@tallyback/shared";

const rpc = {
  base: process.env.NEXT_PUBLIC_BASE_RPC_URL ?? PAYMENT_CHAINS[0].publicRpc,
  unichain: process.env.NEXT_PUBLIC_UNICHAIN_RPC_URL ?? PAYMENT_CHAINS[1].publicRpc,
  lasna: process.env.NEXT_PUBLIC_LASNA_RPC_URL ?? LASNA.publicRpc,
};

export const baseSepolia = defineChain({
  id: BASE_SEPOLIA_ID,
  name: "Base Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpc.base] } },
  blockExplorers: { default: { name: "BaseScan", url: PAYMENT_CHAINS[0].explorer } },
  testnet: true,
});
export const unichainSepolia = defineChain({
  id: UNICHAIN_SEPOLIA_ID,
  name: "Unichain Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpc.unichain] } },
  blockExplorers: { default: { name: "Uniscan", url: PAYMENT_CHAINS[1].explorer } },
  testnet: true,
});
export const lasna = defineChain({
  id: LASNA_ID,
  name: "Reactive Lasna",
  nativeCurrency: { name: "Lasna REACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: [rpc.lasna] } },
  blockExplorers: { default: { name: "Reactscan", url: LASNA.explorer } },
  testnet: true,
});

const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;

export const wagmiConfig = createConfig({
  chains: [lasna, baseSepolia, unichainSepolia],
  connectors: [injected(), ...(projectId ? [walletConnect({ projectId, showQrModal: true })] : [])],
  transports: {
    [LASNA_ID]: http(rpc.lasna),
    [BASE_SEPOLIA_ID]: http(rpc.base),
    [UNICHAIN_SEPOLIA_ID]: http(rpc.unichain),
  },
  ssr: true,
  multiInjectedProviderDiscovery: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}

export const hasWalletConnect = Boolean(projectId);
