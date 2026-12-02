/**
 * Writes docs/openapi.json from the route registry. Routes are registered against a stub context:
 * registration only records schemas, so no database or chain access is needed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { buildOpenApi } from "../apps/api/src/openapi";
import { registerAuthRoutes } from "../apps/api/src/routes/auth";
import { registerIntegrationRoutes } from "../apps/api/src/routes/integrations";
import { registerInvoiceRoutes } from "../apps/api/src/routes/invoices";
import { registerPublicRoutes } from "../apps/api/src/routes/public";
import { registerRecordRoutes } from "../apps/api/src/routes/records";
import type { AppContext } from "../apps/api/src/context";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = Fastify();
const stub = {
  env: { NODE_ENV: "development", WEBHOOK_ALLOW_PRIVATE_NETWORKS: false },
} as unknown as AppContext;
registerAuthRoutes(app as never, stub);
registerInvoiceRoutes(app as never, stub);
registerRecordRoutes(app as never, stub);
registerIntegrationRoutes(app as never, stub);
registerPublicRoutes(app as never, stub);

const spec = buildOpenApi({
  title: "Tallyback API",
  version: "1.0.0",
  serverUrl: "http://localhost:4000",
});
const out = resolve(root, "docs/openapi.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(spec, null, 2) + "\n");
console.log(`wrote ${out}`);
await app.close();
