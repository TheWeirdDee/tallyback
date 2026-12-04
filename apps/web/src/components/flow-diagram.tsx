/** Explanatory diagram of one invoice paid on either network. Illustration only, never live data. */
export function FlowDiagram() {
  const steps = [
    {
      n: 1,
      title: "Customer pays on a network they use",
      body: "USDC goes into an escrow contract on Base Sepolia or Unichain Sepolia. It does not go to the merchant yet.",
    },
    {
      n: 2,
      title: "Reactive decides once",
      body: "A contract on Reactive Lasna sees the deposit and commits the first qualifying payment for the invoice.",
    },
    {
      n: 3,
      title: "Money moves on the same network",
      body: "The merchant receives the amount due. Duplicate and excess deposits go back to the wallet that sent them.",
    },
  ];
  return (
    <figure
      className="rounded-[12px] border border-line bg-surface p-5 sm:p-6"
      aria-labelledby="flow-title"
    >
      <figcaption
        id="flow-title"
        className="mb-4 flex flex-wrap items-center justify-between gap-2 text-sm font-medium text-ink-2"
      >
        <span>How one invoice is settled</span>
        <span className="rounded-full border border-line bg-sunken px-2.5 py-0.5 text-[13px] text-ink-3">
          Illustration of the flow, not live data
        </span>
      </figcaption>
      <svg
        viewBox="0 0 520 300"
        role="img"
        aria-label="Two customer wallets deposit USDC into escrow contracts on Base Sepolia and Unichain Sepolia. A coordinator on Reactive Lasna decides which deposit settles the invoice. The merchant is paid on the winning network and the other deposit is returned on its own network."
        className="h-auto w-full"
      >
        <defs>
          <marker
            id="arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path className="fill-ink-2" d="M0 0 L10 5 L0 10 z" />
          </marker>
        </defs>
        <g className="fill-ink" fontFamily="ui-sans-serif, system-ui, sans-serif" fontSize="13">
          <rect
            className="fill-sunken stroke-line-strong"
            x="8"
            y="20"
            width="132"
            height="52"
            rx="8"
          />
          <text x="74" y="44" textAnchor="middle" fontWeight="600">
            Customer
          </text>
          <text className="fill-ink-3" x="74" y="61" textAnchor="middle">
            pays on Base
          </text>
          <rect
            className="fill-sunken stroke-line-strong"
            x="8"
            y="228"
            width="132"
            height="52"
            rx="8"
          />
          <text x="74" y="252" textAnchor="middle" fontWeight="600">
            Customer
          </text>
          <text className="fill-ink-3" x="74" y="269" textAnchor="middle">
            pays on Unichain
          </text>

          <rect
            className="fill-surface stroke-green"
            x="188"
            y="20"
            width="132"
            height="52"
            rx="8"

            strokeWidth="1.5"
          />
          <text x="254" y="44" textAnchor="middle" fontWeight="600">
            Escrow
          </text>
          <text className="fill-ink-3" x="254" y="61" textAnchor="middle">
            Base Sepolia
          </text>
          <rect
            className="fill-surface stroke-green"
            x="188"
            y="228"
            width="132"
            height="52"
            rx="8"

            strokeWidth="1.5"
          />
          <text x="254" y="252" textAnchor="middle" fontWeight="600">
            Escrow
          </text>
          <text className="fill-ink-3" x="254" y="269" textAnchor="middle">
            Unichain Sepolia
          </text>

          <rect
            className="fill-green-soft stroke-green"
            x="356"
            y="104"
            width="156"
            height="92"
            rx="10"

            strokeWidth="1.5"
          />
          <text x="434" y="136" textAnchor="middle" fontWeight="700">
            Coordinator
          </text>
          <text className="fill-green-strong" x="434" y="154" textAnchor="middle">
            Reactive Lasna
          </text>
          <text className="fill-green-strong" x="434" y="174" textAnchor="middle" fontSize="12">
            decides one winner
          </text>
        </g>
        <g className="stroke-ink-2" strokeWidth="1.6" fill="none" markerEnd="url(#arrow)">
          <path d="M140 46 H186" />
          <path d="M140 254 H186" />
          <path d="M320 46 C 380 46, 380 104, 394 104" />
          <path d="M320 254 C 380 254, 380 196, 394 196" />
        </g>
        <g className="fill-ink-2" fontFamily="ui-sans-serif, system-ui, sans-serif" fontSize="12">
          <text x="254" y="102" textAnchor="middle">
            merchant paid once
          </text>
          <text x="254" y="196" textAnchor="middle">
            duplicate returned
          </text>
        </g>
      </svg>
      <ol className="mt-4 space-y-3 border-t border-line pt-4 text-[15px]">
        {steps.map((s) => (
          <li key={s.n} className="flex gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-green text-[13px] font-semibold text-paper"
            >
              {s.n}
            </span>
            <span>
              <strong className="font-semibold">{s.title}.</strong>{" "}
              <span className="text-ink-2">{s.body}</span>
            </span>
          </li>
        ))}
      </ol>
    </figure>
  );
}
