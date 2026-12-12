#!/usr/bin/env bun
import { loadGatewayConfig } from "@tracepatrol/config";
import { startGateway } from "./server";

const gateway = await startGateway(loadGatewayConfig());
console.log(JSON.stringify({ event: "gateway.listening", url: gateway.url }));
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void gateway.stop().then(() => process.exit(0)));
