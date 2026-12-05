import { ImageResponse } from "next/og";

export const alt =
  "Tallyback: one USDC invoice, get paid once. Two deposits, one payout, one refund.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

/** Share card: the product promise and the race outcome it proves, in the site's colours. */
export default function OpenGraphImage() {
  const row = (dot: string, net: string, what: string, tag: string, tone: string) => (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        border: "1px solid #2a302c",
        borderRadius: 14,
        padding: "18px 24px",
        background: "#121513",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <div style={{ width: 14, height: 14, borderRadius: 7, background: dot }} />
        <div style={{ display: "flex", fontSize: 28, color: "#e8ece9" }}>
          {net}
          <span style={{ color: "#8e968f", marginLeft: 12 }}>{what}</span>
        </div>
      </div>
      <div
        style={{
          fontSize: 22,
          color: tone,
          border: `1px solid ${tone}`,
          borderRadius: 999,
          padding: "4px 16px",
        }}
      >
        {tag}
      </div>
    </div>
  );
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        background: "#0a0c0b",
        padding: 64,
        fontFamily: "sans-serif",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column" }}>
        <div style={{ fontSize: 24, letterSpacing: 4, color: "#8e968f" }}>
          TALLYBACK · USDC INVOICES ON REACTIVE
        </div>
        <div style={{ fontSize: 72, fontWeight: 700, color: "#e8ece9", marginTop: 18 }}>
          One USDC invoice. Get paid once.
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {row("#f0a6ca", "Unichain Sepolia", "deposit", "Paid", "#6fdba5")}
        {row("#8ab8f5", "Base Sepolia", "duplicate deposit", "Refunded", "#8ab8f5")}
        {row("#6fdba5", "Reactive Lasna", "decides which one counts", "Decided", "#c9d1cb")}
      </div>
      <div style={{ fontSize: 22, color: "#8e968f" }}>
        Testnet only · every step has a transaction link
      </div>
    </div>,
    size,
  );
}
