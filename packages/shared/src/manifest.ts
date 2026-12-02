import { z } from "zod";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "address");
const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "bytes32");
const tx = hex32;

const verification = z.object({
  status: z.enum(["verified", "unverified", "unavailable"]),
  verifier: z.string().nullable(),
  url: z.string().url().nullable(),
  checkedAt: z.string().datetime(),
  note: z.string().nullable(),
});

const deployedContract = z.object({
  address,
  deployTx: tx,
  deployBlock: z.number().int().nonnegative(),
  deployBlockHash: hex32,
  deployedAt: z.string().datetime(),
  /** keccak256 of the deployed runtime code (immutable references included). */
  runtimeCodeHash: hex32,
  verification,
});

const paymentChain = z.object({
  chainId: z.number().int().positive(),
  name: z.string(),
  rpcPublicRef: z.string().url(),
  explorer: z.string().url(),
  nativeSymbol: z.string(),
  callbackProxy: address,
  token: z.object({
    address,
    symbol: z.literal("USDC"),
    decimals: z.literal(6),
  }),
  escrow: deployedContract,
  limits: z.object({
    maxLiabilityRaw: z.string().regex(/^\d+$/),
    maxDepositsPerInvoice: z.number().int().positive(),
  }),
});

export const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.enum(["testnet", "isolated-test"]),
  environment: z.literal("testnet"),
  deploymentId: z.string().min(1),
  generatedAt: z.string().datetime(),
  sourceCommit: z.string().regex(/^[0-9a-f]{40}$/),
  abiVersion: z.string(),
  compiler: z.object({
    solc: z.string(),
    evmVersion: z.string(),
    optimizerRuns: z.number().int(),
    viaIR: z.boolean(),
  }),
  owner: address,
  operator: address,
  lasna: z.object({
    chainId: z.literal(5318007),
    name: z.string(),
    rpcPublicRef: z.string().url(),
    explorer: z.string().url(),
    systemContract: address,
    coordinator: deployedContract,
    registry: z.object({
      configureTx: tx,
      freezeTx: tx,
      frozenAtBlock: z.number().int().nonnegative(),
    }),
    cron: z.object({
      emitter: address,
      topic0: hex32,
      interval: z.enum(["cron10", "cron100", "cron1000"]),
    }),
    limits: z.object({
      minDurationSeconds: z.number().int().positive(),
      maxDurationSeconds: z.number().int().positive(),
      maxActiveInvoices: z.number().int().positive(),
      maxRegistrationsPerDay: z.number().int().positive(),
    }),
  }),
  base: paymentChain,
  unichain: paymentChain,
  gasProfile: z.object({
    prepare: z.number().int(),
    open: z.number().int(),
    close: z.number().int(),
    release: z.number().int(),
    refund: z.number().int(),
    pauseIntake: z.number().int(),
    measuredAt: z.string().datetime().nullable(),
    note: z.string(),
  }),
  funding: z.object({
    initialCoordinatorLReact: z.string(),
    initialEscrowNativeBase: z.string(),
    initialEscrowNativeUnichain: z.string(),
  }),
});

export type DeploymentManifest = z.infer<typeof manifestSchema>;

export function parseManifest(json: unknown): DeploymentManifest {
  return manifestSchema.parse(json);
}

/** Terms-hash registry inputs derived from a manifest. */
export function registryOf(m: DeploymentManifest) {
  return {
    baseEscrow: m.base.escrow.address as `0x${string}`,
    unichainEscrow: m.unichain.escrow.address as `0x${string}`,
    baseToken: m.base.token.address as `0x${string}`,
    unichainToken: m.unichain.token.address as `0x${string}`,
  };
}

/**
 * A production process serves only a deployment on the public testnets. A manifest produced by the local
 * harness (`isolated-test`) would present simulated contracts as if they were live, so it is refused there.
 */
export function assertManifestAllowed(nodeEnv: string, manifest: DeploymentManifest): void {
  if (nodeEnv === "production" && manifest.kind !== "testnet") {
    throw new Error(
      `Refusing to run in production with a ${manifest.kind} manifest. Deploy to the public testnets first.`,
    );
  }
}
