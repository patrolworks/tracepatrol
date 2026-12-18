# AGENTS.md

This repository is one of the Patrolworks projects. The rules below are common to every project and are intentionally
lean. Details and checklists are normative in the linked docs.

## Read first

1. [README.md](README.md) — overview, quickstart and layout.
2. [docs/STANDARDS.md](docs/STANDARDS.md) — common structure, directory, documentation, testing and security standards.
3. Project docs: [docs/CONTRACT.md](docs/CONTRACT.md) (normative interfaces), [docs/OPERATIONS.md](docs/OPERATIONS.md),
   [docs/ADAPTERS.md](docs/ADAPTERS.md). Absent/future at this head: `docs/ARCHITECTURE.md`/`docs/ADRs/`,
   `docs/TESTING.md`, `docs/SECURITY.md` and `docs/PATROL-EVENTS.md` (R6.3.1 PR #5, when merged).
4. Internal contributors: the private logbook `patrolworks/patrol-logbook` (README, HANDOFF, `docs/PADROES.md`,
   `docs/DECISOES.md`, active card). PM decisions override.

## Non-negotiable rules (details in `docs/STANDARDS.md`)

- **Scope:** Rust backend, local-first/loopback, macOS + Linux; no desktop/mobile/PTY/Tauri/Leptos; the archived
  TypeScript implementation is reference/golden only, never active code.
- **Workflow:** one card = one PR = one independent reviewer = one isolated DEV worktree; reviewer uses a separate
  read-only clone/worktree; base `main`; never commit/merge/tag/push `main`; risk cards need an approved approach
  gate; reviewer verdict on the exact SHA; squash pins `--match-head-commit` to the approved SHA; PM owns
  scope/cards/merge/tag/credentials/paid calls (`ok`).
- **Structure/directories:** root keeps only standard files (`README.md`, `AGENTS.md`, `LICENSE`,
  `THIRD_PARTY_NOTICES.md`, `CHANGELOG.md`, `.gitattributes`, `.gitignore`, `.gitleaks.toml`, tooling/CI config);
  code in `src/` or `crates/`; tests in `tests/` or `crates/<crate>/tests/`, fixtures in `tests/fixtures/`; scripts
  in `scripts/`; official docs in `docs/`, approved specs in `spec/`, frozen conformance in `conformance/` when
  present. Do not version `target/`, `node_modules/`, build outputs or logs (gates generate local `target/`); a
  committed `dist/` only when explicitly approved with manifest/hash. No secrets, machine paths, archives/legacy
  copies, or logbook files in product repos.
- **Documentation:** official docs live in this repo `docs/`; new and updated official docs are written in
  **English** (translation of legacy PT docs is tracked separately in project docs card, not required here); single
  source (no duplicate/stale copies); docs-as-code in the same PR as behavior/CLI/contract changes; verified
  commands/examples and relative links; no docs without normative rules/checklists. Root docs limited to allowed
  files.
- **Tests/CI:** deterministic synthetic fixtures; no external network/live services, paid model calls or real
  credentials in tests; loopback (`127.0.0.1`/`::1`) is allowed where required; CI may acquire pinned/verified
  toolchain/deps/tools (pins/checksums; offline where applicable). Negative and mutation proofs for invariants.
  CI workflow `.github/workflows/ci.yml` is authoritative; in tracepatrol its real gates are `cargo fmt --all --
  --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked`,
  `cargo build --workspace --locked`, `cargo doc --workspace --no-deps --locked` with `RUSTDOCFLAGS="-D warnings"`,
  CLI smoke (`cargo run --locked -- --version` / binary `--version`) and `scripts/ci/*` (hygiene, machine-paths,
  gitleaks/deps, fixtures); build/doc/`--version` are real CI gates here, not merely local supplementary. Other
  repos may use their workflow's exact command set; run the exact CI commands plus any local supplementary gate.
  CI Ubuntu green on head and on `main` after merge; flaky tests are bugs (no blind retry or sleep);
  concurrency/timer tests 20x isolated + 3 parallel suites; no tiered/`continue-on-error`/unauthorized self-hosted
  CI.
- **Security:** never commit or print secrets, tokens, canaries, PII or machine paths in code/docs/fixtures/tests/
  logs/DTO/errors/argv/env/body/PR; keys/token files 0600 (owner/nlink/nofollow); declare `local-trusted` vs
  `sandbox`; no silent fallback (missing required capability refuses at admission); no `unsafe`, new deps,
  schema/migration changes, global config, third-party plugins or proxies without PM `ok`; pins + lockfile +
  licenses.
- **Waiver:** a PM/SHA waiver applies only to pending/queued hosted macOS jobs (never to failed steps); Ubuntu CI
  must be green on the exact head; after squash, green `main` CI is verified before the next merge.
- **Stop/escalate:** if a requirement conflicts or needs schema/dependency/Cargo feature/paid/global/secret
  decisions, stop and ask the lead/PM; never widen scope.
- **Reporting:** report head SHA, evidence (commands/results), mutations/negatives, limitations, clean worktree and
  feedback v2.12 (1–3 bullets).

## Tracepatrol specifics

- Rust binary with its own SQLite database (`trace/1`), single writer; never reads the Patrol database; local-first;
  redaction happens before hashing/persisting; state dir 0700, `auth.token` 0600, loopback-only HTTP.
- Project docs: [README.md](README.md), [AGENTS.md](AGENTS.md), [docs/STANDARDS.md](docs/STANDARDS.md),
  [docs/CONTRACT.md](docs/CONTRACT.md), [docs/OPERATIONS.md](docs/OPERATIONS.md),
  [docs/ADAPTERS.md](docs/ADAPTERS.md); future `docs/PATROL-EVENTS.md` (R6.3.1 PR #5, when merged; absent at this
  head); fixtures under `tests/fixtures/`; CI scripts under `scripts/ci/`.
- Public repo: no secrets, PII, machine paths, raw payloads or private logbook content; no new deps/schema without
  PM `ok`; synthetic fixtures only.
