import { postgres, type Sql } from "kybersql";

// Kept on `globalThis`, so that a hot reload doesn't make another client.
const kept = globalThis as { sql?: Sql };
export const sql = (kept.sql ??= postgres(process.env.DATABASE_URL!));
