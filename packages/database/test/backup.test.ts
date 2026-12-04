import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { backupDatabase, restoreDatabase, createDb, runMigrations, type DbHandle } from "../src";

const adminUrl =
  process.env.TEST_DATABASE_URL ?? "postgres://tallyback:tallyback@localhost:5432/tallyback";
const key = "ab".repeat(32);
const databases: { name: string; url: string; db: DbHandle }[] = [];
beforeAll(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  for (const suffix of ["source", "target"]) {
    const name = `tb_backup_${Date.now()}_${suffix}`;
    await admin.query(`create database ${name}`);
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const db = createDb(url.toString());
    await runMigrations(db.db);
    databases.push({ name, url: url.toString(), db });
  }
  await admin.end();
});
afterAll(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  for (const d of databases) {
    await d.db.close();
    await admin.query(`drop database ${d.name} with (force)`);
  }
  await admin.end();
});

it("encrypts and restores private metadata, preserves uint256 precision, and refuses destructive restores", async () => {
  const [source, target] = databases;
  const user = (
    await source!.db.pool.query("insert into users(wallet) values($1) returning id", [
      `0x${"11".repeat(20)}`,
    ])
  ).rows[0] as { id: string };
  const ws = (
    await source!.db.pool.query(
      "insert into workspaces(owner_id,name,slug) values($1,'Private business','private-restore') returning id",
      [user.id],
    )
  ).rows[0] as { id: string };
  const exact = "123456789012345678901234567890";
  await source!.db.pool.query(
    "insert into invoices(workspace_id,public_id,merchant,salt,amount_raw,expires_at,chain_mask,metadata_hash,terms_json,reference,title) values($1,'private-public-id',$2,$3,$4,now(),1,$3,'{}','PRIVATE-1','Private invoice')",
    [ws.id, `0x${"11".repeat(20)}`, `0x${"22".repeat(32)}`, exact],
  );
  const encrypted = await backupDatabase(source!.url, key);
  expect(encrypted).not.toContain("Private invoice");
  expect(encrypted).not.toContain(exact);
  await expect(restoreDatabase(target!.url, "cd".repeat(32), encrypted)).rejects.toThrow();
  expect(await restoreDatabase(target!.url, key, encrypted)).toBe(3);
  const row = (await target!.db.pool.query("select title,amount_raw::text from invoices"))
    .rows[0] as { title: string; amount_raw: string };
  expect(row).toEqual({ title: "Private invoice", amount_raw: exact });
  await expect(restoreDatabase(target!.url, key, encrypted)).rejects.toThrow("empty target");
  expect((await target!.db.pool.query("select count(*)::int as n from invoices")).rows[0]).toEqual({
    n: 1,
  });
});
