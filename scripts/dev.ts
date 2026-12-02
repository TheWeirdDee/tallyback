/**
 * pnpm dev
 *
 * Starts the isolated local stack (scripts/dev-stack.ts) and the web app in development mode, wired to
 * each other. Stops everything on Ctrl+C. The local chains are a harness, not Reactive and not the public
 * networks.
 */
import { type ChildProcess, spawn } from "node:child_process";

const rpc = {
  base: "http://127.0.0.1:8545",
  unichain: "http://127.0.0.1:8546",
  lasna: "http://127.0.0.1:8547",
};
const children: ChildProcess[] = [];
const stopAll = (code = 0) => {
  for (const c of children) if (!c.killed) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 800).unref();
};
process.on("SIGINT", () => stopAll());
process.on("SIGTERM", () => stopAll());

const stack = spawn("pnpm", ["exec", "tsx", "scripts/dev-stack.ts"], {
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, LOG_LEVEL: process.env.LOG_LEVEL ?? "warn" },
});
children.push(stack);
stack.on("exit", (c) => {
  console.error("The local stack exited. Is PostgreSQL running? See README, 'Run it locally'.");
  stopAll(c ?? 1);
});

let webStarted = false;
stack.stdout!.on("data", (d: Buffer) => {
  const text = d.toString();
  process.stdout.write(text);
  if (!webStarted && text.includes("READY")) {
    webStarted = true;
    const web = spawn("pnpm", ["--filter", "@tallyback/web", "run", "dev"], {
      stdio: "inherit",
      env: {
        ...process.env,
        API_ORIGIN: "http://127.0.0.1:4000",
        NEXT_PUBLIC_BASE_RPC_URL: rpc.base,
        NEXT_PUBLIC_UNICHAIN_RPC_URL: rpc.unichain,
        NEXT_PUBLIC_LASNA_RPC_URL: rpc.lasna,
      },
    });
    children.push(web);
    web.on("exit", (c) => stopAll(c ?? 0));
    console.log(
      "\nWeb app: http://localhost:3000   API: http://localhost:4000   (test wallets: see README)",
    );
  }
});
