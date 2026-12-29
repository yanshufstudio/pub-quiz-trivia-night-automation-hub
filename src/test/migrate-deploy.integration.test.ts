import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";

/** scripts/migrate-deploy.ts, which every Vercel build runs against its database. */
const dir = mkdtempSync(path.join(tmpdir(), "migrate-deploy-"));
const url = `file:${path.join(dir, "test.db")}`;
let db: Client;

const run = (command: string, databaseUrl = url) =>
  execSync(command, { env: { ...process.env, VERCEL: "", DATABASE_URL: databaseUrl }, encoding: "utf8", stdio: "pipe" });

beforeAll(() => {
  run("npm run db:deploy");
  db = createClient({ url });
});

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("npm run db:deploy", () => {
  it("leaves a history that Prisma's own CLI reads as up to date", () => {
    expect(run("npx prisma migrate status")).toContain("Database schema is up to date!");
  });

  it("applies nothing a second time", async () => {
    const before = (await db.execute(`SELECT * FROM "_prisma_migrations"`)).rows;
    expect(run("npm run db:deploy")).toContain("No pending migrations to apply.");
    expect((await db.execute(`SELECT * FROM "_prisma_migrations"`)).rows).toEqual(before);
  });

  it("refuses a database whose last migration never finished", async () => {
    await db.execute(`UPDATE "_prisma_migrations" SET "finished_at" = NULL WHERE "migration_name" LIKE '%_add_language'`);
    expect(() => run("npm run db:deploy")).toThrow(/_add_language started and has not finished/);
  });

  it("refuses a hosted database off Vercel, unless told --remote", () => {
    expect(() => run("npm run db:deploy", "libsql://hosted.invalid")).toThrow(/Nothing was changed/);
  });

  it("refuses a database that has tables and no history", async () => {
    const other = `file:${path.join(dir, "other.db")}`;
    const client = createClient({ url: other });
    await client.execute(`CREATE TABLE "Someone" ("id" TEXT)`);
    client.close();
    expect(() => run("npm run db:deploy", other)).toThrow(/no migration history/);
  });
});
