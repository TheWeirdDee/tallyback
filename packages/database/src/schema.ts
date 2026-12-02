import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** uint256 base units. Always read and written as decimal strings, never JS numbers. */
const uint256 = (name: string) => numeric(name, { precision: 78, scale: 0 });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
/** Chain ids, block numbers and log indexes fit in a 64-bit integer; read as bigint. */
const big = (name: string) => bigint(name, { mode: "bigint" });

/* ------------------------------------------------------------------------------------------ */
/* Accounts and sessions                                                                      */
/* ------------------------------------------------------------------------------------------ */

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Lowercase 0x address of the owning wallet. */
    wallet: text("wallet").notNull(),
    siweChainId: big("siwe_chain_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("users_wallet_uq").on(t.wallet),
    check("users_wallet_fmt", sql`${t.wallet} ~ '^0x[0-9a-f]{40}$'`),
  ],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    /** Validated defaults for future drafts only (recipients, expiry). Never alters registered invoices. */
    defaults: jsonb("defaults")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("workspaces_slug_uq").on(t.slug),
    index("workspaces_owner_idx").on(t.ownerId),
    check("workspaces_name_len", sql`char_length(${t.name}) between 1 and 80`),
  ],
);

export const authNonces = pgTable(
  "auth_nonces",
  {
    hash: text("hash").primaryKey(),
    domain: text("domain").notNull(),
    issuedAt: ts("issued_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
  },
  (t) => [index("auth_nonces_expiry_idx").on(t.expiresAt)],
);

export const sessions = pgTable(
  "sessions",
  {
    /** SHA-256 of the opaque session token. The raw token is never stored. */
    tokenHash: text("token_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    nonceHash: text("nonce_hash").references(() => authNonces.hash),
    csrfHash: text("csrf_hash").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    /** 24h idle expiry. */
    expiresAt: ts("expires_at").notNull(),
    /** 7d absolute expiry. */
    absoluteExpiresAt: ts("absolute_expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expiry_idx").on(t.expiresAt)],
);

/* ------------------------------------------------------------------------------------------ */
/* Invoices                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export const invoices = pgTable(
  "invoices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** High-entropy public identifier (192 bits, base64url). Not derived from the on-chain id. */
    publicId: text("public_id").notNull(),
    /** Canonical on-chain invoice id, computed when the draft is created. */
    onchainId: text("onchain_id"),
    merchant: text("merchant").notNull(),
    salt: text("salt").notNull(),
    termsHash: text("terms_hash"),
    amountRaw: uint256("amount_raw").notNull(),
    expiresAt: ts("expires_at").notNull(),
    chainMask: smallint("chain_mask").notNull(),
    recipientBase: text("recipient_base"),
    recipientUnichain: text("recipient_unichain"),
    metadataHash: text("metadata_hash").notNull(),
    /** Immutable commitment inputs as signed, for audit and import. */
    termsJson: jsonb("terms_json").notNull(),
    reference: text("reference").notNull(),
    title: text("title").notNull(),
    merchantDisplayName: text("merchant_display_name"),
    /** AES-256-GCM ciphertext of optional customer details (name, email). Never on chain. */
    customerEnc: text("customer_enc"),
    note: text("note"),
    tags: text("tags")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** DRAFT until a registration is observed on chain, then REGISTERED. */
    lifecycle: text("lifecycle").notNull().default("DRAFT"),
    registrationTx: text("registration_tx"),
    /* Projection of coordinator state (rebuilt from canonical chain events). */
    phase: smallint("phase").notNull().default(0),
    version: smallint("version").notNull().default(0),
    prepareAckMask: smallint("prepare_ack_mask").notNull().default(0),
    openAckMask: smallint("open_ack_mask").notNull().default(0),
    winnerDepositId: text("winner_deposit_id"),
    acceptedChainId: big("accepted_chain_id"),
    registeredAtChain: ts("registered_at_chain"),
    projectionAsOf: ts("projection_as_of"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("invoices_public_id_uq").on(t.publicId),
    uniqueIndex("invoices_onchain_id_uq").on(t.onchainId),
    index("invoices_workspace_created_idx").on(t.workspaceId, t.createdAt, t.id),
    index("invoices_workspace_phase_idx").on(t.workspaceId, t.phase),
    index("invoices_workspace_reference_idx").on(t.workspaceId, t.reference),
    check("invoices_amount_nonneg", sql`${t.amountRaw} >= 0`),
    check("invoices_chain_mask", sql`${t.chainMask} between 1 and 3`),
    check("invoices_lifecycle", sql`${t.lifecycle} in ('DRAFT','REGISTERED')`),
    check("invoices_merchant_fmt", sql`${t.merchant} ~ '^0x[0-9a-f]{40}$'`),
    check("invoices_title_len", sql`char_length(${t.title}) between 1 and 140`),
    check("invoices_reference_len", sql`char_length(${t.reference}) between 1 and 64`),
  ],
);

export const invoiceItems = pgTable(
  "invoice_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    label: text("label").notNull(),
    quantity: text("quantity").notNull(),
    unitAmountRaw: uint256("unit_amount_raw").notNull(),
    lineAmountRaw: uint256("line_amount_raw").notNull(),
  },
  (t) => [
    uniqueIndex("invoice_items_ordinal_uq").on(t.invoiceId, t.ordinal),
    check("invoice_items_nonneg", sql`${t.unitAmountRaw} >= 0 and ${t.lineAmountRaw} >= 0`),
  ],
);

export const invoiceChains = pgTable(
  "invoice_chains",
  {
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    chainId: big("chain_id").notNull(),
    escrow: text("escrow").notNull(),
    token: text("token").notNull(),
    recipient: text("recipient").notNull(),
    prepareState: text("prepare_state").notNull().default("PENDING"),
    openState: text("open_state").notNull().default("PENDING"),
    closeState: text("close_state").notNull().default("NONE"),
    lastVerifiedAt: ts("last_verified_at"),
  },
  (t) => [primaryKey({ columns: [t.invoiceId, t.chainId] })],
);

/* ------------------------------------------------------------------------------------------ */
/* Chain facts and projections                                                                */
/* ------------------------------------------------------------------------------------------ */

/** Immutable raw facts. Only `canonical` and `finality` ever change (reorg handling). */
export const chainEvents = pgTable(
  "chain_events",
  {
    chainId: big("chain_id").notNull(),
    blockHash: text("block_hash").notNull(),
    txHash: text("tx_hash").notNull(),
    logIndex: big("log_index").notNull(),
    contract: text("contract").notNull(),
    topic0: text("topic0").notNull(),
    topics: jsonb("topics").notNull(),
    data: text("data").notNull(),
    blockNumber: big("block_number").notNull(),
    blockTimestamp: ts("block_timestamp").notNull(),
    /** Stream name, e.g. coordinator or escrow. */
    stream: text("stream").notNull(),
    kind: text("kind").notNull(),
    decoded: jsonb("decoded").notNull(),
    invoiceOnchainId: text("invoice_onchain_id"),
    /** Operation id for coordinator operation events and escrow results, for invoice linkage. */
    opId: text("op_id"),
    canonical: boolean("canonical").notNull().default(true),
    finality: text("finality").notNull().default("included"),
    firstObservedAt: ts("first_observed_at").notNull().defaultNow(),
    ingestedAt: ts("ingested_at").notNull().defaultNow(),
    abiVersion: text("abi_version").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.blockHash, t.txHash, t.logIndex] }),
    index("chain_events_height_idx").on(t.chainId, t.canonical, t.blockNumber),
    index("chain_events_invoice_idx").on(t.invoiceOnchainId, t.canonical),
    index("chain_events_tx_idx").on(t.txHash),
    index("chain_events_op_idx").on(t.opId),
  ],
);

export const checkpoints = pgTable(
  "checkpoints",
  {
    chainId: big("chain_id").notNull(),
    stream: text("stream").notNull(),
    lastScannedBlock: big("last_scanned_block").notNull(),
    lastScannedHash: text("last_scanned_hash").notNull(),
    lastSafeBlock: big("last_safe_block"),
    lastFinalizedBlock: big("last_finalized_block"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.stream] })],
);

/** Block hashes of recent scanned blocks, used to find the common ancestor after a reorg. */
export const scannedBlocks = pgTable(
  "scanned_blocks",
  {
    chainId: big("chain_id").notNull(),
    blockNumber: big("block_number").notNull(),
    blockHash: text("block_hash").notNull(),
    parentHash: text("parent_hash").notNull(),
    blockTimestamp: ts("block_timestamp").notNull(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.blockNumber] })],
);

export const deposits = pgTable(
  "deposits",
  {
    depositId: text("deposit_id").primaryKey(),
    invoiceOnchainId: text("invoice_onchain_id").notNull(),
    invoiceUuid: uuid("invoice_uuid").references(() => invoices.id, { onDelete: "set null" }),
    chainId: big("chain_id").notNull(),
    escrow: text("escrow").notNull(),
    payer: text("payer").notNull(),
    receivedRaw: uint256("received_raw").notNull(),
    /** Origin `block.timestamp` carried in the DepositReceived event. */
    depositedAt: ts("deposited_at").notNull(),
    sourceTx: text("source_tx").notNull(),
    sourceBlock: big("source_block").notNull(),
    sourceLogIndex: big("source_log_index").notNull(),
    observedAt: ts("observed_at").notNull().defaultNow(),
    decision: smallint("decision").notNull().default(0),
    reason: smallint("reason").notNull().default(0),
    decisionTx: text("decision_tx"),
    decisionBlockTimestamp: ts("decision_block_timestamp"),
    releaseAmountRaw: uint256("release_amount_raw").notNull().default("0"),
    refundAmountRaw: uint256("refund_amount_raw").notNull().default("0"),
    releaseOpId: text("release_op_id"),
    refundOpId: text("refund_op_id"),
    releasedConfirmedRaw: uint256("released_confirmed_raw").notNull().default("0"),
    refundedConfirmedRaw: uint256("refunded_confirmed_raw").notNull().default("0"),
    status: text("status").notNull().default("ESCROWED"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("deposits_chain_escrow_deposit_uq").on(t.chainId, t.escrow, t.depositId),
    index("deposits_invoice_idx").on(t.invoiceOnchainId),
    index("deposits_payer_idx").on(t.payer),
    check("deposits_amount_pos", sql`${t.receivedRaw} > 0`),
    check(
      "deposits_conservation",
      sql`${t.releasedConfirmedRaw} + ${t.refundedConfirmedRaw} <= ${t.receivedRaw}`,
    ),
    check(
      "deposits_alloc_sum",
      sql`${t.decision} = 0 or ${t.releaseAmountRaw} + ${t.refundAmountRaw} = ${t.receivedRaw}`,
    ),
  ],
);

export const operations = pgTable(
  "operations",
  {
    opId: text("op_id").primaryKey(),
    invoiceOnchainId: text("invoice_onchain_id"),
    depositId: text("deposit_id"),
    kind: smallint("kind").notNull(),
    destinationChainId: big("destination_chain_id").notNull(),
    destination: text("destination").notNull(),
    subjectId: text("subject_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    version: big("version").notNull(),
    expectedAmountRaw: uint256("expected_amount_raw"),
    expectedRecipient: text("expected_recipient"),
    /** Coordinator state: 1 Queued, 2 Requested, 3 Acked, 4 Superseded, 5 NeedsAttention. */
    state: smallint("state").notNull().default(1),
    attempts: integer("attempts").notNull().default(0),
    createdTx: text("created_tx").notNull(),
    createdAtChain: ts("created_at_chain").notNull(),
    /** Escrow-side application result once an OperationApplied event is observed. */
    appliedResult: smallint("applied_result"),
    appliedTx: text("applied_tx"),
    appliedChainId: big("applied_chain_id"),
    appliedAmountRaw: uint256("applied_amount_raw"),
    appliedRecipient: text("applied_recipient"),
    appliedAt: ts("applied_at"),
    ackedTx: text("acked_tx"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("operations_invoice_idx").on(t.invoiceOnchainId),
    index("operations_deposit_idx").on(t.depositId),
    index("operations_state_idx").on(t.state),
    check("operations_attempts_nonneg", sql`${t.attempts} >= 0`),
  ],
);

export const callbackAttempts = pgTable(
  "callback_attempts",
  {
    opId: text("op_id")
      .notNull()
      .references(() => operations.opId, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    requestTx: text("request_tx").notNull(),
    requestBlock: big("request_block").notNull(),
    requestLogIndex: big("request_log_index"),
    /** Destination chain transaction that delivered the callback, when correlated. Null = unknown. */
    destinationTx: text("destination_tx"),
    status: text("status").notNull().default("REQUESTED"),
    error: text("error"),
    gasLimit: big("gas_limit"),
    costRaw: uint256("cost_raw"),
    nativeCurrency: text("native_currency"),
    requestedAt: ts("requested_at").notNull(),
    seenAt: ts("seen_at"),
    confirmedAt: ts("confirmed_at"),
  },
  (t) => [primaryKey({ columns: [t.opId, t.attempt] })],
);

export const projectionConflicts = pgTable(
  "projection_conflicts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceOnchainId: text("invoice_onchain_id"),
    depositId: text("deposit_id"),
    opId: text("op_id"),
    type: text("type").notNull(),
    detectedAt: ts("detected_at").notNull().defaultNow(),
    evidence: jsonb("evidence").notNull(),
    status: text("status").notNull().default("OPEN"),
  },
  (t) => [index("projection_conflicts_status_idx").on(t.status, t.detectedAt)],
);

/** Invoices whose projection must be rebuilt. Written in the same transaction as new chain events. */
export const projectionDirty = pgTable("projection_dirty", {
  invoiceOnchainId: text("invoice_onchain_id").primaryKey(),
  markedAt: ts("marked_at").notNull().defaultNow(),
});

/** Latest sampled operational facts per chain (RPC freshness, balances, debt, reserves). */
export const healthSnapshots = pgTable(
  "health_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chainId: big("chain_id").notNull(),
    ok: boolean("ok").notNull(),
    data: jsonb("data").notNull(),
    sampledAt: ts("sampled_at").notNull().defaultNow(),
  },
  (t) => [index("health_snapshots_chain_time_idx").on(t.chainId, t.sampledAt)],
);

/* ------------------------------------------------------------------------------------------ */
/* Integration surface                                                                        */
/* ------------------------------------------------------------------------------------------ */

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    /** SHA-256 of a >=256-bit random secret. The secret is shown once and never stored. */
    secretHash: text("secret_hash").notNull(),
    scopes: text("scopes").array().notNull(),
    expiresAt: ts("expires_at"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("api_keys_prefix_uq").on(t.keyPrefix),
    index("api_keys_workspace_idx").on(t.workspaceId),
  ],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    workspaceId: uuid("workspace_id").notNull(),
    key: text("key").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    resourceId: text("resource_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.key, t.method, t.path] }),
    index("idempotency_expiry_idx").on(t.expiresAt),
  ],
);

export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    events: text("events").array().notNull(),
    /** AES-256-GCM ciphertext of the signing secret. */
    secretEnc: text("secret_enc").notNull(),
    /** Previous secret, valid for a short overlap after rotation. */
    previousSecretEnc: text("previous_secret_enc"),
    previousSecretUntil: ts("previous_secret_until"),
    active: boolean("active").notNull().default(true),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastVerifiedAt: ts("last_verified_at"),
  },
  (t) => [index("webhooks_workspace_idx").on(t.workspaceId)],
);

export const outbox = pgTable(
  "outbox",
  {
    /** Deterministic per canonical semantic transition; redelivery keeps the same id. */
    eventId: text("event_id").primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    sourceRefs: jsonb("source_refs").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    eligibleAt: ts("eligible_at").notNull().defaultNow(),
    status: text("status").notNull().default("PENDING"),
  },
  (t) => [
    index("outbox_status_eligible_idx").on(t.status, t.eligibleAt),
    index("outbox_workspace_idx").on(t.workspaceId, t.createdAt),
  ],
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => outbox.eventId, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    requestId: text("request_id").notNull(),
    statusCode: integer("status_code"),
    errorCategory: text("error_category"),
    attemptedAt: ts("attempted_at").notNull().defaultNow(),
    nextAttemptAt: ts("next_attempt_at"),
    responseDigest: text("response_digest"),
    manual: boolean("manual").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.webhookId, t.eventId, t.attempt] }),
    index("webhook_deliveries_due_idx").on(t.nextAttemptAt),
  ],
);

/** Per (webhook, event) delivery state used by the dispatcher. */
export const webhookTargets = pgTable(
  "webhook_targets",
  {
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => outbox.eventId, { onDelete: "cascade" }),
    status: text("status").notNull().default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    lockedUntil: ts("locked_until"),
    deliveredAt: ts("delivered_at"),
  },
  (t) => [
    primaryKey({ columns: [t.webhookId, t.eventId] }),
    index("webhook_targets_due_idx").on(t.status, t.nextAttemptAt),
  ],
);

/* ------------------------------------------------------------------------------------------ */
/* Evidence and audit                                                                         */
/* ------------------------------------------------------------------------------------------ */

export const evidenceRuns = pgTable(
  "evidence_runs",
  {
    runId: text("run_id").primaryKey(),
    scenario: text("scenario").notNull(),
    commitSha: text("commit_sha").notNull(),
    deploymentId: text("deployment_id").notNull(),
    startedAt: ts("started_at").notNull(),
    endedAt: ts("ended_at"),
    status: text("status").notNull(),
    conditions: jsonb("conditions").notNull(),
    links: jsonb("links").notNull(),
    measurements: jsonb("measurements").notNull(),
    failures: jsonb("failures")
      .notNull()
      .default(sql`'[]'::jsonb`),
    record: jsonb("record").notNull(),
    importedAt: ts("imported_at").notNull().defaultNow(),
  },
  (t) => [index("evidence_runs_started_idx").on(t.startedAt)],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id"),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    resource: text("resource"),
    requestId: text("request_id"),
    metadata: jsonb("metadata")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("audit_workspace_time_idx").on(t.workspaceId, t.createdAt)],
);

export type User = typeof users.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type Invoice = typeof invoices.$inferSelect;
export type NewInvoice = typeof invoices.$inferInsert;
export type Deposit = typeof deposits.$inferSelect;
export type Operation = typeof operations.$inferSelect;
export type ChainEventRow = typeof chainEvents.$inferSelect;
export type OutboxRow = typeof outbox.$inferSelect;
