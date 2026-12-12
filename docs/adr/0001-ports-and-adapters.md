# 0001. Ports and adapters, without `modules/`

**Status:** accepted, 2026-11-28.

**Context.** The product receives, stores and serves one kind of data. There are no business slices with their own
tables and operations.

**Decision.** `packages/kernel` has the pure rules; each vendor lives in an adapter package; `apps/` composes. A table of
allowed imports is checked in test. The memory index is a port (`packages/memory`) with a conformance suite.

**Consequences.** Changing the index means writing another adapter. If business slices appear, moving to `modules/` is
its own plan.
