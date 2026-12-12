#!/usr/bin/env bun
import { userInfo } from "node:os";
import { connectBus } from "@tracepatrol/bus";
import { loadAdminNats, loadAdminPostgres, loadAdminProfile } from "@tracepatrol/config";
import { connectPostgres } from "@tracepatrol/store-postgres";
import { run } from "./cli";

process.exit(
  await run(process.argv.slice(2), {
    actor: userInfo().username,
    profile: loadAdminProfile(),
    async postgres() {
      const store = connectPostgres(loadAdminPostgres());
      await store.migrate();
      return store;
    },
    bus: async () => connectBus(loadAdminNats()),
    out: (line) => console.log(line),
    note: (line) => console.error(line),
  }),
);
