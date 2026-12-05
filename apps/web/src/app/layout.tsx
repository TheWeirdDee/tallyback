import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Providers } from "../components/providers";
import "./globals.css";

const SITE =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.VERCEL_ENV === "production"
    ? "https://tallyback-chi.vercel.app"
    : "http://localhost:3000");

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: { default: "Tallyback | One USDC invoice. Get paid once.", template: "%s | Tallyback" },
  description:
    "Multichain stablecoin invoicing and automatic duplicate-payment refunds. Let your client choose Base or Unichain; Reactive settles one payment and returns the rest. Testnet only.",
  applicationName: "Tallyback",
  openGraph: {
    type: "website",
    siteName: "Tallyback",
    title: "Tallyback | One USDC invoice. Get paid once.",
    description:
      "Multichain USDC invoicing with automatic duplicate-payment refunds. Testnet only.",
  },
  twitter: {
    card: "summary_large_image",
    title: "Tallyback",
    description: "One USDC invoice. Get paid once. Testnet only.",
  },
  icons: { icon: "/icon.svg" },
};

export const viewport: Viewport = { themeColor: "#0a0c0b", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
