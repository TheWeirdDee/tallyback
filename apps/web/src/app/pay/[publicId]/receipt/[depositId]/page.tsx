import type { Metadata } from "next";
import { PublicShell } from "../../../../../components/site";
import { Receipt } from "./receipt";

export const metadata: Metadata = {
  title: "Receipt",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function ReceiptPage({
  params,
}: {
  params: Promise<{ publicId: string; depositId: string }>;
}) {
  const { publicId, depositId } = await params;
  return (
    <PublicShell>
      <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:py-12">
        <Receipt publicId={publicId} depositId={depositId} />
      </div>
    </PublicShell>
  );
}
