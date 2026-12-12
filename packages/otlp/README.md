# @tracepatrol/otlp

OTLP/HTTP protobuf for the tracepatrol receivers, from the official definitions.

- `proto/opentelemetry/`: `common`, `resource`, `trace`, `logs`, `metrics` and the three collector services from
  [`open-telemetry/opentelemetry-proto`](https://github.com/open-telemetry/opentelemetry-proto) **v1.11.1**
  (commit `b3f75588eb23c5fca62264edd05d382de49beb1a`), Apache-2.0 (`proto/opentelemetry/LICENSE`).
- `proto/google/rpc/status.proto`: from [`googleapis/googleapis`](https://github.com/googleapis/googleapis) at commit
  `fc38bc195c0db21fbf363f2b6d824b191e7496d1`, for the error body OTLP/HTTP requires.
- `src/generated/otlp.{js,d.ts}`: static code from `protobufjs-cli` (`bun run generate`). It is committed, so nothing
  is generated at run time. Do not edit it by hand.
- `src/generated/schema.json`: the same schema as data, from the same command.
- `src/generated/manifest.json`: the hashes of the three artifacts, of every pinned `.proto`, of the generator and of
  the `protobufjs`/`protobufjs-cli` versions. `src/generated.test.ts` recomputes them: a changed proto, tool or artifact
  fails the test until `bun run generate` writes the new manifest. The test does not run the generator, because `pbts`
  goes through jsdoc/requizzle, which does not work when the `node` of its shebang is Bun; the manifest gives the same
  proof without it.
- `src/protobuf.ts`: protobuf bytes into the OTLP/JSON shape, export responses and `google.rpc.Status`.
- `src/wire.ts`: every item, from either encoding, is checked against the schema and put into one canonical form
  before anything reads it. A field of the wrong type rejects its item; unknown fields are ignored.

To move to a new opentelemetry-proto release: replace the files under `proto/opentelemetry/`, update the tag and commit
above, run `bun run generate` (it writes the artifacts and the manifest), and run `bun test`. The generation needs a
real `node` on the PATH for the `pbts` shebang.
