import type { Metadata } from "next";
import { ConnectFlow } from "./connect-flow";
import { PublicShell } from "../../components/site";

export const metadata: Metadata = { title: "Connect your wallet", robots: { index: false } };

export default function ConnectPage() {
  return (
    <PublicShell>
      <ConnectFlow />
    </PublicShell>
  );
}
