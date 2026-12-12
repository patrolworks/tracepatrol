import { SQL } from "bun";
import { admin } from "./admin";
import { access } from "./auth";
import { memory } from "./memory";
import { MIGRATIONS, migrate } from "./migrate";
import { recallDocuments } from "./recall";
import { search } from "./search";

export type PostgresStore = ReturnType<typeof admin> &
  ReturnType<typeof access> &
  ReturnType<typeof memory> &
  ReturnType<typeof search> & {
    recallDocuments: ReturnType<typeof recallDocuments>;
    /** Applies what is missing; how many. Safe to run from several processes at once, and again. */
    migrate(dir?: string): Promise<number>;
    ping(): Promise<boolean>;
    close(): Promise<void>;
  };

export function connectPostgres(url: string, { timeoutMs = 5000 } = {}): PostgresStore {
  const sql = new SQL({
    url,
    connectionTimeout: 5,
    // The server cancels what runs or waits for a lock too long, which frees the connection.
    connection: {
      statement_timeout: String(timeoutMs),
      lock_timeout: String(timeoutMs),
    },
  });
  return {
    ...admin(sql),
    ...access(sql),
    ...memory(sql),
    ...search(sql),
    recallDocuments: recallDocuments(sql),
    migrate: (dir = MIGRATIONS) => migrate(sql, dir),
    async ping() {
      try {
        await sql`select 1`;
        return true;
      } catch {
        return false;
      }
    },
    close: () => sql.end(),
  };
}
