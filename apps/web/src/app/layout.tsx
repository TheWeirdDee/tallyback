import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Providers } from "../components/providers";
import "./globals.css";

const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: { default: "Tallyback | One USDC invoice, two ways to pay", template: "%s | Tallyback" },
  description:
    "Multichain stablecoin invoicing and automatic duplicate-payment refunds. Let your client choose Base or Unichain; Reactive settles one payment and returns the rest. Testnet only.",
  applicationName: "Tallyback",
  openGraph: {
    type: "website",
    siteName: "Tallyback",
    title: "Tallyback | One USDC invoice, two ways to pay",
    description:
      "Multichain USDC invoicing with automatic duplicate-payment refunds. Testnet only.",
  },
  twitter: {
    card: "summary",
    title: "Tallyback",
    description: "One USDC invoice, two ways to pay. Testnet only.",
  },
  icons: { icon: "/icon.svg" },
};

export const viewport: Viewport = { themeColor: "#faf9f5", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
