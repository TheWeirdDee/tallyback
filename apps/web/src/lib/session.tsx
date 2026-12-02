"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { createSiweMessage } from "viem/siwe";
import { api, ApiError } from "./api";

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  defaults: Record<string, unknown>;
  createdAt: string;
}
export interface Me {
  user: { id: string; wallet: string };
  workspaces: Workspace[];
}

interface Ctx {
  me: Me | null;
  loading: boolean;
  workspace: Workspace | null;
  setWorkspaceId(id: string): void;
  signIn(args: {
    address: `0x${string}`;
    chainId: number;
    signMessage(message: string): Promise<`0x${string}`>;
  }): Promise<void>;
  signOut(): Promise<void>;
  refresh(): Promise<void>;
}

const SessionContext = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [wsId, setWsId] = useState<string | null>(null);
  useEffect(() => {
    try {
      setWsId(localStorage.getItem("tb:workspace"));
    } catch {
      /* storage may be unavailable; the first workspace is used */
    }
  }, []);

  // Public pages (checkout, receipts, docs, proof) never need the session, so they do not ask for it.
  const pathname = usePathname();
  const needsSession = pathname.startsWith("/app") || pathname.startsWith("/connect");
  const q = useQuery({
    queryKey: ["me"],
    enabled: needsSession,
    queryFn: async () => {
      try {
        return (await api<Me>("GET", "/me")).data;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 30_000,
    retry: false,
  });

  const me = q.data ?? null;
  const workspace = useMemo(
    () => me?.workspaces.find((w) => w.id === wsId) ?? me?.workspaces[0] ?? null,
    [me, wsId],
  );

  const setWorkspaceId = useCallback((id: string) => {
    setWsId(id);
    try {
      localStorage.setItem("tb:workspace", id);
    } catch {
      /* ignore */
    }
  }, []);

  const signIn: Ctx["signIn"] = useCallback(
    async ({ address, chainId, signMessage }) => {
      const { data: n } = await api<{ nonce: string; domain: string }>("POST", "/auth/nonce");
      const message = createSiweMessage({
        address,
        chainId,
        domain: n.domain,
        nonce: n.nonce,
        uri: window.location.origin,
        version: "1",
        statement: "Sign in to Tallyback. This is free and does not move funds.",
      });
      const signature = await signMessage(message);
      await api("POST", "/auth/verify", { body: { message, signature } });
      await qc.invalidateQueries({ queryKey: ["me"] });
    },
    [qc],
  );

  const signOut = useCallback(async () => {
    try {
      await api("POST", "/auth/logout");
    } finally {
      qc.clear();
      await qc.invalidateQueries({ queryKey: ["me"] });
    }
  }, [qc]);

  const value: Ctx = {
    me,
    loading: q.isLoading,
    workspace,
    setWorkspaceId,
    signIn,
    signOut,
    refresh: async () => {
      await qc.invalidateQueries({ queryKey: ["me"] });
    },
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Ctx {
  const c = useContext(SessionContext);
  if (!c) throw new Error("useSession must be used inside SessionProvider");
  return c;
}
