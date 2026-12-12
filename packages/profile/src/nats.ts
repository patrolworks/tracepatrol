/** The `scale` profile: the gateway publishes to the queue, as it always did. */
import type { Bus } from "@tracepatrol/bus";
import type { TelemetrySink } from "@tracepatrol/kernel";

export function natsSink(bus: Bus): TelemetrySink {
  return {
    accept: (envelopes, signal) => bus.publish(envelopes, signal),
    status: () => bus.status(),
    ping: () => bus.ping(),
    /** The sink opened the connection, so it closes it. */
    close: () => bus.close(),
  };
}
