import type { NextConfig } from "next";

const apiOrigin = process.env.API_ORIGIN ?? "http://localhost:4000";

const config: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ["@tallyback/shared", "@tallyback/sdk"],
  // The browser talks to the API through this origin, so the session cookie is first-party and the
  // API's strict origin and CSRF checks see the web origin.
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${apiOrigin}/api/:path*` },
      { source: "/openapi.json", destination: `${apiOrigin}/openapi.json` },
    ];
  },
  // wagmi's connector barrel references Base Account, whose server SDK has optional x402 payment
  // modules. Tallyback never uses them and browsers never reach those code paths.
  webpack(cfg) {
    for (const m of [
      "@x402/core/client",
      "@x402/evm",
      "@x402/evm/exact/client",
      "@x402/evm/upto/client",
      "@x402/svm/exact/client",
    ]) {
      cfg.resolve.alias[m] = false;
    }
    // Optional peers of wallet SDKs that only matter in React Native or Node logging.
    cfg.resolve.alias["@react-native-async-storage/async-storage"] = false;
    cfg.externals = [...(cfg.externals ?? []), "pino-pretty"];
    return cfg;
  },
  async headers() {
    const csp = [
      "default-src 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      // Wallet SDKs and the Next runtime need inline and eval-free scripts only from this origin.
      `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
      // RPC reads from the browser go through public endpoints; WalletConnect needs its relay.
      "connect-src 'self' https://*.walletconnect.com wss://*.walletconnect.com https://*.walletconnect.org wss://*.walletconnect.org https://sepolia.base.org https://sepolia.unichain.org https://lasna-rpc.rnk.dev http://127.0.0.1:* http://localhost:*",
    ].join("; ");
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default config;
