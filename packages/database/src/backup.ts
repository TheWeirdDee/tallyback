import pg from "pg";
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";

interface TableSnapshot {
  name: string;
  columns: string[];
  rows: (string | null)[][];
}
interface Snapshot {
  version: 1;
  createdAt: string;
  schemaHash: string;
  tables: TableSnapshot[];
}
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const keyBytes = (key: string) => {
  if (!/^[0-9a-f]{64}$/i.test(key))
    throw new Error("Backup encryption key must be 32 bytes of hex.");
  return Buffer.from(key, "hex");
};
async function catalog(client: pg.Client) {
  const columns = (
    await client.query<{ table_name: string; column_name: string; udt_name: string }>(
      "select table_name,column_name,udt_name from information_schema.columns where table_schema='public' order by table_name,ordinal_position",
    )
  ).rows;
  const dependencies = (
    await client.query<{ child: string; parent: string }>(
      "select c.relname as child,p.relname as parent from pg_constraint f join pg_class c on c.oid=f.conrelid join pg_class p on p.oid=f.confrelid join pg_namespace n on n.oid=c.relnamespace where f.contype='f' and n.nspname='public' and c.oid<>p.oid",
    )
  ).rows;
  const remaining = new Set(columns.map((c) => c.table_name));
  const order: string[] = [];
  while (remaining.size) {
    const ready = [...remaining].filter(
      (name) => !dependencies.some((d) => d.child === name && remaining.has(d.parent)),
    );
    if (!ready.length)
      throw new Error("Cyclic backup table dependencies require an explicit migration.");
    for (const name of ready) {
      remaining.delete(name);
      order.push(name);
    }
  }
  return {
    columns,
    order,
    hash: createHash("sha256").update(JSON.stringify(columns)).digest("hex"),
  };
}

/** A consistent encrypted logical snapshot. Column text preserves uint256 and timestamp precision. */
export async function backupDatabase(url: string, key: string): Promise<string> {
  const keyBuffer = keyBytes(key);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    const schema = await catalog(client);
    const tables: TableSnapshot[] = [];
    for (const name of schema.order) {
      const columns = schema.columns.filter((c) => c.table_name === name).map((c) => c.column_name);
      const result = await client.query({
        text: `select ${columns.map((c) => `${ident(c)}::text`).join(",")} from public.${ident(name)}`,
        rowMode: "array",
      });
      tables.push({ name, columns, rows: result.rows as (string | null)[][] });
    }
    await client.query("commit");
    const payload: Snapshot = {
      version: 1,
      createdAt: new Date().toISOString(),
      schemaHash: schema.hash,
      tables,
    };
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keyBuffer, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), "utf8"),
      cipher.final(),
    ]);
    return JSON.stringify({
      version: 1,
      iv: iv.toString("hex"),
      tag: cipher.getAuthTag().toString("hex"),
      ciphertext: encrypted.toString("base64"),
    });
  } finally {
    await client.end();
  }
}

/** Restores only into an empty, already-migrated database. It never truncates existing data. */
export async function restoreDatabase(
  url: string,
  key: string,
  encrypted: string,
): Promise<number> {
  const envelope = JSON.parse(encrypted) as {
    version: number;
    iv: string;
    tag: string;
    ciphertext: string;
  };
  if (envelope.version !== 1) throw new Error("Unsupported backup version.");
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(key), Buffer.from(envelope.iv, "hex"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "hex"));
  const payload = JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8"),
  ) as Snapshot;
  if (payload.version !== 1) throw new Error("Unsupported snapshot version.");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("begin");
    const schema = await catalog(client);
    if (schema.hash !== payload.schemaHash || payload.tables.length !== schema.order.length)
      throw new Error("Backup schema differs from the migrated target database.");
    await client.query(
      `lock table ${schema.order.map((n) => `public.${ident(n)}`).join(",")} in access exclusive mode`,
    );
    for (const name of schema.order) {
      if ((await client.query(`select 1 from public.${ident(name)} limit 1`)).rowCount)
        throw new Error("Restore requires an empty target database.");
    }
    let count = 0;
    for (const name of schema.order) {
      const table = payload.tables.find((t) => t.name === name);
      const columns = schema.columns.filter((c) => c.table_name === name).map((c) => c.column_name);
      if (!table || JSON.stringify(table.columns) !== JSON.stringify(columns))
        throw new Error("Backup columns do not match the target.");
      for (const row of table.rows) {
        if (row.length !== columns.length) throw new Error("Malformed backup row.");
        await client.query(
          `insert into public.${ident(name)} (${columns.map(ident).join(",")}) values (${columns.map((_, i) => `$${i + 1}`).join(",")})`,
          row,
        );
        count++;
      }
    }
    await client.query("commit");
    return count;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await client.end();
  }
}
