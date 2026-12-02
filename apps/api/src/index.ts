import { loadApiEnv } from "./config";
import { buildApp } from "./app";

const env = loadApiEnv();
const built = await buildApp({ env });
await built.app.listen({ port: env.PORT, host: "0.0.0.0" });

const shutdown = async (signal: string) => {
  built.app.log.info({ signal }, "shutting down");
  await built.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
