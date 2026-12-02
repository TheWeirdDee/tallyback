import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createDb, runMigrations, type DbHandle } from "../src";

const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://tallyback:tallyback@localhost:5432/tallyback";

let h: DbHandle;
let dbName: string;

beforeAll(async () => {
  dbName = `tb_schema_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${dbName}`;
  h = createDb(u.toString(), { max: 2 });
  await runMigrations(h.db);
});

afterAll(async () => {
  await h.close();
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${dbName} with (force)`);
  await admin.end();
});

const q = (text: string, params: unknown[] = []) => h.pool.query(text, params);

describe("migrations from a clean database", () => {
  it("creates every PRD table", async () => {
    const r = await q(
      "select table_name from information_schema.tables where table_schema='public' order by 1",
    );
    const names = r.rows.map((x) => x.table_name as string);
    for (const t of [
      "users",
      "workspaces",
      "sessions",
      "auth_nonces",
      "invoices",
      "invoice_items",
      "invoice_chains",
      "deposits",
      "operations",
      "callback_attempts",
      "chain_events",
      "checkpoints",
      "projection_conflicts",
      "api_keys",
      "idempotency_keys",
      "webhooks",
      "outbox",
      "webhook_deliveries",
      "evidence_runs",
      "audit_events",
    ]) {
      expect(names, t).toContain(t);
    }
  });

  it("is idempotent when applied twice", async () => {
    await expect(runMigrations(h.db)).resolves.toBeUndefined();
  });
});

describe("constraints enforce protocol rules", () => {
  it("stores uint256 exactly and rejects negatives", async () => {
    const wallet = "0x" + "a".repeat(40);
    const u = await q("insert into users (wallet) values ($1) returning id", [wallet]);
    const w = await q(
      "insert into workspaces (owner_id,name,slug) values ($1,'W','w-1') returning id",
      [u.rows[0].id],
    );
    const max = (2n ** 256n - 1n).toString();
    await q(
      `insert into invoices (workspace_id,public_id,merchant,salt,amount_raw,expires_at,chain_mask,metadata_hash,terms_json,reference,title)
       values ($1,'pub1',$2,'0x01',$3,now(),3,'0x00','{}','R1','T')`,
      [w.rows[0].id, wallet, max],
    );
    const back = await q("select amount_raw from invoices where public_id='pub1'");
    expect(back.rows[0].amount_raw).toBe(max);
    await expect(
      q(
        `insert into invoices (workspace_id,public_id,merchant,salt,amount_raw,expires_at,chain_mask,metadata_hash,terms_json,reference,title)
         values ($1,'pub2',$2,'0x01',-1,now(),3,'0x00','{}','R2','T')`,
        [w.rows[0].id, wallet],
      ),
    ).rejects.toThrow(/invoices_amount_nonneg/);
  });

  it("requires lowercase wallets and unique ones", async () => {
    await expect(
      q("insert into users (wallet) values ($1)", ["0x" + "A".repeat(40)]),
    ).rejects.toThrow(/users_wallet_fmt/);
    await expect(
      q("insert into users (wallet) values ($1)", ["0x" + "a".repeat(40)]),
    ).rejects.toThrow(/users_wallet_uq/);
  });

  it("rejects an invalid chain mask and duplicate public ids", async () => {
    const w = await q("select id from workspaces limit 1");
    const wallet = "0x" + "a".repeat(40);
    const base = [w.rows[0].id, wallet];
    await expect(
      q(
        `insert into invoices (workspace_id,public_id,merchant,salt,amount_raw,expires_at,chain_mask,metadata_hash,terms_json,reference,title)
         values ($1,'pub3',$2,'0x01',5,now(),4,'0x00','{}','R3','T')`,
        base,
      ),
    ).rejects.toThrow(/invoices_chain_mask/);
    await expect(
      q(
        `insert into invoices (workspace_id,public_id,merchant,salt,amount_raw,expires_at,chain_mask,metadata_hash,terms_json,reference,title)
         values ($1,'pub1',$2,'0x01',5,now(),3,'0x00','{}','R4','T')`,
        base,
      ),
    ).rejects.toThrow(/invoices_public_id_uq/);
  });

  it("guards per-deposit conservation and allocation sums", async () => {
    const dep = `0x${"1".repeat(64)}`;
    const common = [
      dep,
      "0x" + "2".repeat(64),
      84532,
      "0x" + "3".repeat(40),
      "0x" + "4".repeat(40),
    ];
    await q(
      `insert into deposits (deposit_id,invoice_onchain_id,chain_id,escrow,payer,received_raw,deposited_at,source_tx,source_block,source_log_index)
       values ($1,$2,$3,$4,$5,100,now(),'0xaa',1,0)`,
      common,
    );
    await expect(
      q(
        "update deposits set released_confirmed_raw=60, refunded_confirmed_raw=50 where deposit_id=$1",
        [dep],
      ),
    ).rejects.toThrow(/deposits_conservation/);
    await expect(
      q(
        "update deposits set decision=1, release_amount_raw=60, refund_amount_raw=30 where deposit_id=$1",
        [dep],
      ),
    ).rejects.toThrow(/deposits_alloc_sum/);
    await q(
      "update deposits set decision=1, release_amount_raw=60, refund_amount_raw=40 where deposit_id=$1",
      [dep],
    );
  });

  it("uses the same event only once (provenance key)", async () => {
    const vals = [
      84532,
      "0xb1",
      "0xt1",
      0,
      "0xc",
      "0xt0",
      "[]",
      "0x",
      1,
      "coordinator",
      "InvoiceRegistered",
      "{}",
      "v1",
    ];
    const insert = `insert into chain_events (chain_id,block_hash,tx_hash,log_index,contract,topic0,topics,data,block_number,block_timestamp,stream,kind,decoded,abi_version)
      values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,now(),$10,$11,$12::jsonb,$13)`;
    await q(insert, vals);
    await expect(q(insert, vals)).rejects.toThrow(/duplicate key/);
  });

  it("keeps idempotency keys unique per workspace, key, method and path", async () => {
    const w = await q("select id from workspaces limit 1");
    const args = [w.rows[0].id, "key-12345678", "POST", "/api/v1/x", "h"];
    const ins = `insert into idempotency_keys (workspace_id,key,method,path,request_hash,expires_at) values ($1,$2,$3,$4,$5, now() + interval '7 days')`;
    await q(ins, args);
    await expect(q(ins, args)).rejects.toThrow(/duplicate key/);
  });

  it("supports numeric arithmetic beyond 64-bit without precision loss", async () => {
    const r = await q("select (('1' || repeat('0',40))::numeric(78,0) + 1)::text as v");
    expect(r.rows[0].v).toBe("1" + "0".repeat(39) + "1");
  });
});
