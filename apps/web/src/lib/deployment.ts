"use client";

import { useGet, type Deployment } from "./queries";

export function useDeployment() {
  const q = useGet<Deployment>(["deployment"], "/public/deployment");
  const d = q.data?.data;
  const coordinator = d?.contracts.find((c) => c.role === "InvoiceCoordinator")?.address;
  const escrow = (chainId: number) =>
    d?.contracts.find((c) => c.role === "InvoiceEscrow" && c.chainId === chainId)?.address;
  return { ...q, deployment: d, coordinator, escrow };
}
