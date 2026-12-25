// Loaded by the `prisma` CLI (generate/migrate/studio), which does not read
// `.env` itself. The app's own env loading (src/lib/db.ts, via Next) is
// unaffected.
import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  // Local files only: Prisma 7's own migrate commands refuse a libsql:// URL,
  // so deploys apply migrations with `npm run db:deploy` instead (see
  // scripts/migrate-deploy.ts).
  datasource: {
    url: process.env.DATABASE_URL ?? "file:./prisma/dev.db",
  },
});
