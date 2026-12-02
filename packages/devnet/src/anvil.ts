import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AnvilHandle {
  port: number;
  rpc: string;
  chainId: number;
  proc: ChildProcess;
  stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const p = addr.port;
        srv.close(() => resolvePort(p));
      } else reject(new Error("no port"));
    });
  });
}

function anvilBinary(): string {
  return process.env.ANVIL_BIN ?? join(homedir(), ".foundry", "bin", "anvil");
}

export async function startAnvil(chainId: number, fixedPort?: number): Promise<AnvilHandle> {
  const port = fixedPort ?? (await freePort());
  const proc = spawn(
    anvilBinary(),
    ["--chain-id", String(chainId), "--port", String(port), "--silent"],
    {
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  proc.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  const rpc = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const r = await fetch(rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (proc.exitCode !== null) throw new Error(`anvil exited early: ${stderr}`);
    if (Date.now() > deadline) throw new Error(`anvil did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port,
    rpc,
    chainId,
    proc,
    stop: async () => {
      if (proc.exitCode !== null) return;
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    },
  };
}
