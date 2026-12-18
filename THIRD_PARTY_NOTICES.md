# Third-party notices

This project is licensed under the MIT License (see `LICENSE`).

## Direct dependencies (R6.1.1)

The crate uses the following crates from crates.io, pinned exactly in `Cargo.toml` and
`Cargo.lock`:

- `rusqlite` 0.44.0 (bundled SQLite; MIT)
- `serde` 1.0.228 (MIT or Apache-2.0)
- `serde_json` 1.0.150 (MIT or Apache-2.0)
- `thiserror` 2.0.21 (MIT or Apache-2.0)
- `sha2` 0.10.9 (MIT or Apache-2.0)
- `hex` 0.4.3 (MIT or Apache-2.0)
- `getrandom` 0.4.4 (MIT or Apache-2.0)

Their transitive dependencies and licenses are recorded in `Cargo.lock`; no third-party
source code is vendored into this repository in this slice.

## Future OTLP protocol definitions

When the local OTLP/HTTP receiver (R6.1.2) vendors protocol definitions from
`open-telemetry/opentelemetry-proto` (Apache License 2.0), the corresponding `LICENSE` and
`NOTICE` files and attribution will be kept alongside the vendored files (for example under
`src/otlp/generated/`) and referenced here.
