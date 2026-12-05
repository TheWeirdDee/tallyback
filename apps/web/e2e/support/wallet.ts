import type { Page } from "@playwright/test";
import { createWalletClient, defineChain, http, type Hex } from "viem";
import type { LocalAccount } from "viem/accounts";
import { RPC } from "./chain";

export interface TestWallet {
  /** The next signing or sending request is rejected, as if the user pressed "reject". */
  rejectNext(): void;
  /** Transaction hashes sent so far, in order. */
  sent: { chainId: number; hash: Hex; to: string | null }[];
  chainId(): number;
}

/**
 * Installs an EIP-1193 provider in the page. Requests are answered in Node: signing and sending use the
 * public Anvil test account, and read calls are forwarded to the current chain's RPC. This exists only for
 * automated tests against the isolated local stack.
 */
export async function installWallet(
  page: Page,
  account: LocalAccount,
  startChainId = 84532,
  rpc: Record<number, string> = RPC,
): Promise<TestWallet> {
  let chain = startChainId;
  let reject = false;
  const sent: TestWallet["sent"] = [];
  const wallets = new Map<number, ReturnType<typeof createWalletClient>>();
  const walletFor = (id: number) => {
    let w = wallets.get(id);
    if (!w) {
      w = createWalletClient({
        account,
        chain: defineChain({
          id,
          name: `anvil-${id}`,
          nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
          rpcUrls: { default: { http: [rpc[id]!] } },
        }),
        transport: http(rpc[id]),
      });
      wallets.set(id, w);
    }
    return w;
  };

  const walletRpc = async (id: number, method: string, params: unknown[]) => {
    const r = await fetch(rpc[id]!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await r.json()) as { result?: unknown }).result;
  };

  await page.exposeFunction(
    "__tbWallet",
    async (method: string, params: unknown[]): Promise<unknown> => {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [account.address];
        case "eth_chainId":
          return `0x${chain.toString(16)}`;
        case "net_version":
          return String(chain);
        case "wallet_switchEthereumChain": {
          const id = Number.parseInt((params[0] as { chainId: string }).chainId, 16);
          if (!rpc[id]) throw Object.assign(new Error("Unrecognized chain"), { code: 4902 });
          chain = id;
          return null;
        }
        case "personal_sign": {
          if (reject) {
            reject = false;
            throw new Error("USER_REJECTED");
          }
          return account.signMessage({ message: { raw: params[0] as Hex } });
        }
        case "eth_sendTransaction": {
          if (reject) {
            reject = false;
            throw new Error("USER_REJECTED");
          }
          const t = params[0] as { to?: Hex; data?: Hex; value?: Hex };
          const w = walletFor(chain);
          // The public Lasna RPC sometimes reports nonce 0 for a busy account; ask for the latest count
          // explicitly so the transaction is not built on a stale nonce.
          const nonce =
            chain === 5318007
              ? Number.parseInt(
                  (await walletRpc(chain, "eth_getTransactionCount", [
                    account.address,
                    "latest",
                  ])) as string,
                  16,
                )
              : undefined;
          const hash = await w.sendTransaction({
            account,
            chain: w.chain,
            to: t.to,
            data: t.data,
            value: t.value ? BigInt(t.value) : undefined,
            ...(nonce !== undefined ? { nonce } : {}),
          });
          sent.push({ chainId: chain, hash, to: t.to ?? null });
          return hash;
        }
        default: {
          const r = await fetch(rpc[chain]!, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          });
          const j = (await r.json()) as {
            result?: unknown;
            error?: { message: string; code: number };
          };
          if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
          return j.result;
        }
      }
    },
  );

  await page.addInitScript(() => {
    const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
    const emit = (ev: string, ...a: unknown[]) => listeners.get(ev)?.forEach((f) => f(...a));
    const call = (window as unknown as { __tbWallet(m: string, p: unknown[]): Promise<unknown> })
      .__tbWallet;
    let last: unknown = null;
    (window as unknown as { ethereum: unknown }).ethereum = {
      isTestWallet: true,
      async request({ method, params }: { method: string; params?: unknown[] }) {
        try {
          const r = await call(method, params ?? []);
          if (method === "wallet_switchEthereumChain") {
            const id = (params![0] as { chainId: string }).chainId;
            if (last !== id) emit("chainChanged", id);
            last = id;
          }
          return r;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (msg.includes("USER_REJECTED"))
            throw Object.assign(new Error("User rejected the request."), { code: 4001 });
          const code = (e as { code?: number }).code;
          throw Object.assign(new Error(msg), { code: code ?? -32603 });
        }
      },
      on(ev: string, f: (...a: unknown[]) => void) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(f);
      },
      removeListener(ev: string, f: (...a: unknown[]) => void) {
        listeners.get(ev)?.delete(f);
      },
    };
  });

  return { rejectNext: () => (reject = true), sent, chainId: () => chain };
}
