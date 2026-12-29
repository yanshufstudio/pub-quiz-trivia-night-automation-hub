import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { config } from "dotenv";

/**
 * `npm run db:deploy`: applies pending migrations, as `prisma migrate deploy`
 * did up to Prisma 6. Prisma 7's refuses a libsql:// URL (P1013), and Turso is
 * what production runs on.
 *
 * It keeps the same record in the same `_prisma_migrations` table, so what
 * Prisma applied stays applied and Prisma's own commands still read it. Like
 * Prisma, it stops at a migration that failed half-way, and ignores applied
 * migrations this checkout does not have (another branch's, on the preview
 * database).
 *
 * Off Vercel it only touches a local file unless given `--remote`, so a
 * hosted DATABASE_URL in someone's .env is never migrated by surprise.
 */
// Read before .env is loaded: `vercel env pull` writes VERCEL=1 into it.
const remoteAllowed = process.env.VERCEL === "1" || process.argv.includes("--remote");
config({ quiet: true });

const MIGRATIONS = path.resolve(__dirname, "../prisma/migrations");
const url = process.env.DATABASE_URL ?? "file:./prisma/dev.db";

// The timestamp format Prisma writes.
const now = () => new Date().toISOString().replace("Z", "+00:00");

async function main() {
  if (!url.startsWith("file:") && !remoteAllowed) {
    throw new Error("DATABASE_URL is not a local file. Nothing was changed. To migrate a hosted database, pass -- --remote.");
  }
  const db = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });

  const tables = (
    await db.execute(`SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%'`)
  ).rows.map((row) => row.name);
  if (!tables.includes("_prisma_migrations")) {
    if (tables.length > 0) throw new Error("The database has tables but no migration history; refusing to touch it.");
    await db.execute(`CREATE TABLE "_prisma_migrations" (
      "id"                    TEXT PRIMARY KEY NOT NULL,
      "checksum"              TEXT NOT NULL,
      "finished_at"           DATETIME,
      "migration_name"        TEXT NOT NULL,
      "logs"                  TEXT,
      "rolled_back_at"        DATETIME,
      "started_at"            DATETIME NOT NULL DEFAULT current_timestamp,
      "applied_steps_count"   INTEGER UNSIGNED NOT NULL DEFAULT 0
    )`);
  }

  const { rows } = await db.execute(
    `SELECT "migration_name", "finished_at" FROM "_prisma_migrations" WHERE "rolled_back_at" IS NULL`
  );
  const failed = rows.find((row) => row.finished_at === null);
  if (failed) {
    throw new Error(
      `${failed.migration_name} started and has not finished. If another deploy is running, wait for it and deploy again. ` +
        `Otherwise, by hand, undo what it changed and set its "rolled_back_at" in _prisma_migrations to retry it, or complete it and set its "finished_at".`
    );
  }

  const applied = new Set(rows.map((row) => row.migration_name));
  const pending = readdirSync(MIGRATIONS)
    .filter((name) => existsSync(path.join(MIGRATIONS, name, "migration.sql")) && !applied.has(name))
    .sort();

  for (const name of pending) {
    const sql = readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8");
    const id = randomUUID();
    // Conditional, so of two deploys at once only one runs the migration.
    const claim = await db.execute({
      sql: `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "started_at") SELECT ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE "migration_name" = ? AND "rolled_back_at" IS NULL)`,
      args: [id, createHash("sha256").update(sql).digest("hex"), name, now(), name],
    });
    if (claim.rowsAffected === 0) throw new Error(`Another deploy is applying ${name}. Deploy again once it has finished.`);
    try {
      await db.executeMultiple(sql);
    } catch (error) {
      await db.execute({ sql: `UPDATE "_prisma_migrations" SET "logs" = ? WHERE "id" = ?`, args: [String(error), id] });
      throw new Error(`${name} failed`, { cause: error });
    }
    await db.execute({
      sql: `UPDATE "_prisma_migrations" SET "finished_at" = ?, "applied_steps_count" = 1 WHERE "id" = ?`,
      args: [now(), id],
    });
    console.log(`Applied ${name}`);
  }
  console.log(pending.length ? `${pending.length} migrations applied.` : "No pending migrations to apply.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
