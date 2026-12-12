#!/usr/bin/env bun
import { loadIngesterConfig } from "@tracepatrol/config";
import { startIngester } from "./server";

const config = loadIngesterConfig();
if (config.profile === "standard") {
  console.error("ingester: not used in the standard profile");
  process.exit(2);
}
const ingester = await startIngester(config);
console.log(JSON.stringify({ event: "ingester.running" }));
void ingester.ready.then(() => console.log(JSON.stringify({ event: "ingester.ready" })));
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void ingester.stop().then(() => process.exit(0)));
