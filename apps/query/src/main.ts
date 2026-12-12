#!/usr/bin/env bun
import { loadQueryConfig } from "@tracepatrol/config";
import { startQuery } from "./server";

const query = await startQuery(loadQueryConfig());
console.log(JSON.stringify({ event: "query.listening", url: query.url }));
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void query.stop().then(() => process.exit(0)));
