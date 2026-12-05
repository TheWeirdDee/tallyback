# Demo video

A narrated walkthrough, under three minutes, of the hosted app on the public testnets. The screen footage is a
real run: the merchant signs in and registers an invoice through the web app, two payers deposit at the same
moment on two networks, one is paid and the other refunded. Waiting time is sped up and marked on screen.

## What it shows, in order

1. One sentence on what Tallyback does.
2. The double-payment problem.
3. Merchant connects a wallet and signs in (a signature, not a transaction).
4. Merchant registers a 1 USDC invoice on Reactive Lasna; the payment link goes live once both escrows confirm.
5. Two payers connect their own wallets and approve exactly the invoice amount.
6. Both deposit at once, one on Base Sepolia and one on Unichain Sepolia.
7. One payer is settled, the other refunded on its own network. The merchant's invoice shows Paid.
8. The transactions: payment detail and the proof page with the deposit, the Reactive decision and the callbacks.
9. How Reactive is used: events from both escrows, one coordinator on Lasna that commits one decision, authenticated
   callbacks that move the money.
10. Retries, replay safety and the keeper.
11. Measured numbers from the recorded races.

## Honest labels

- The wallets are EIP-1193 test wallets injected into the page (the interface MetaMask and Rabby expose), driven by
  keystores that stay in Node. The video says so. A real-extension pass is a separate manual check in
  [acceptance-testing.md](acceptance-testing.md).
- The footage of the live run is real time with the waiting sped up; the speed is shown on screen.
- The timing figures are the recorded campaign numbers (2-second polling), not figures measured in the video.

## How it was made

- Footage: `apps/web/e2e-live/demo-capture.ts` drives the hosted app with Playwright, records each actor's screen
  and writes a timeline of timestamps and element rectangles, so the editor can zoom and underline exactly the
  right element. It spends real testnet funds from the wallets in `.secrets/keystores`.

      cd apps/web
      PW_CHANNEL=msedge node ../../node_modules/tsx/dist/cli.mjs e2e-live/demo-capture.ts <outDir>

- Editing: a Remotion project (React) with a keyframed camera, underline and ring marks, split screens and an animated
  Reactive diagram, timed to the narration.
- Narration: Cartesia text to speech, one clip per scene, so scene lengths follow the voice.
- Encoding: Remotion's bundled FFmpeg to one H.264/AAC MP4.
