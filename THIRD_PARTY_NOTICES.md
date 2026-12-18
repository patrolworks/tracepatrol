# Third-party notices

This project is licensed under the MIT License (see `LICENSE`).

## Direct dependencies

Pinned exactly in `Cargo.toml` and `Cargo.lock` (R6.1.1 + R6.1.2):

- `rusqlite` 0.44.0 (bundled SQLite; MIT)
- `serde` 1.0.228, `serde_json` 1.0.150, `thiserror` 2.0.21, `sha2` 0.10.9, `hex` 0.4.3,
  `getrandom` 0.4.4 (MIT / Apache-2.0 as recorded in the lock)
- `tokio` 1.54.2, `hyper` 1.13.1, `hyper-util` 0.1.22, `http-body-util` 0.1.5, `http` 1.6.0,
  `prost` 0.14.6, `prost-types` 0.14.6, `flate2` 1.1.9 (`rust_backend`), `subtle` 2.6.1,
  `zeroize` 1.9.2, `bytes` 1.12.2 (MIT / Apache-2.0 as recorded in the lock)

`prost-build` 0.14.6 is used only by the separate, non-workspace generation project under
`scripts/gen/` and is not a build dependency of `tracepatrol`.

## OpenTelemetry Protocol (OTLP) proto definitions

Vendored under `src/otlp/proto/` with generated Rust under `src/otlp/generated/` from
`open-telemetry/opentelemetry-proto` v1.12.0, commit
`ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0`:

- Copyright 2019 OpenTelemetry Authors
- Licensed under the Apache License, Version 2.0 (see `src/otlp/generated/LICENSE` and
  `src/otlp/generated/NOTICE`; the upstream repository has no separate NOTICE file, so the local
  NOTICE records attribution and license terms)
- SHA-256 hashes of the vendored proto, generated Rust and license files are in
  `src/otlp/generated/MANIFEST.sha256`; CI validates the manifest and attribution.

No OpenTelemetry SDK, Collector, cloud exporter, gRPC/`tonic`, TLS/network stack, or Patrol crate
is linked or bundled.
