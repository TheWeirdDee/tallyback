import type { Metadata } from "next";
import { PublicShell } from "../../../components/site";
import { Checkout } from "./checkout";

export const metadata: Metadata = {
  title: "Pay invoice",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function PayPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = await params;
  return (
    <PublicShell>
      <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:py-12">
        <Checkout publicId={publicId} />
      </div>
    </PublicShell>
  );
}
