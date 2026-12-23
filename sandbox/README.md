# sandbox

Native Rust workspace for `signet-simulator`, the contract simulator the
`signet` CLI drives as a subprocess. It is a separate executable, never linked
into the CLI. The design is in [`docs/CLI_RUST_BRIDGE.md`](../docs/CLI_RUST_BRIDGE.md)
(see section 5 for how it is located and released).

This is not `packages/contracts`. That workspace builds Soroban contracts for
`wasm32v1-none` and optimises for size; this one builds a native binary
optimised for speed, with `panic = "unwind"` so a request can be caught without
killing the process.

## Layout

| Path         | What                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `simulator/` | The `signet-simulator` binary, over a library (`src/lib.rs`) the fuzz targets also drive                                                                          |
| `protocol/`  | JSON Schemas (`schema/v1/`) and golden NDJSON transcripts for every message in `docs/CLI_RUST_BRIDGE.md`; `check-transcripts.mjs` validates one against the other |
| `fuzz/`      | cargo-fuzz targets and their seed corpus ([Fuzzing](#fuzzing)); excluded from default members, so plain `cargo` skips it                                          |

## Message loop

With no arguments the binary reads NDJSON from stdin and writes NDJSON to
stdout (docs/CLI_RUST_BRIDGE.md §1-§3):

- `simulator/src/framing.rs` reads lines up to 64 MiB. A longer line gets a
  `bad_request` error (`detail.kind: "line_too_long"`) and the reader resumes
  at the next newline.
- `simulator/src/dispatch.rs` parses the envelope, echoes `id`, and checks
  `version` on every message (`unsupported_version` on a mismatch). The first
  message must be `hello`, answered with `hello_ack`; `shutdown` answers and
  exits 0. Anything else is a `bad_request` with the reason in `detail`.
- The loop runs inside `catch_unwind`. On a panic it makes a best-effort write
  of an `internal_panic` error and exits 101 without handling further input.
- Stdout is written only through one serialised writer. Logs go to stderr via
  `tracing`; set `SIGNET_SIMULATOR_LOG` (for example `debug`) to change the
  level (default `warn`).

```bash
echo '{"version":1,"id":"hello","type":"hello","client_protocol_version":1}'   | sandbox/target/release/signet-simulator
```

Started with no arguments and no input the binary waits for a message, which
looks like a hang. `signet-simulator --help` (or `-h`) says what it is, shows
the line above, and lists `--version` and the two environment variables that
change its behaviour, `SIGNET_SIMULATOR_LOG` and
`SIGNET_SIMULATOR_MEMORY_LIMIT`, with their defaults. Any other argument is
refused with exit code 2.

## Build and test

Run from the repo root (or `cd sandbox` and drop `--manifest-path`):

```bash
cargo build --release --locked --manifest-path sandbox/Cargo.toml
# -> sandbox/target/release/signet-simulator

cargo test --locked --manifest-path sandbox/Cargo.toml
cargo clippy --locked --manifest-path sandbox/Cargo.toml -- -D warnings
cargo fmt --all --check --manifest-path sandbox/Cargo.toml
```

Or use the root Makefile, which skips with a one-line notice when `cargo` is
missing: `make sandbox-build`, `make sandbox-test`, `make sandbox-lint`,
`make check-fmt-sandbox` (also folded into `make build`/`test`/`lint`/`check-fmt`).

The first build compiles `soroban-env-host` and takes several minutes.

## Fuzzing

The simulator parses what the CLI relays from RPC nodes and from bundles other
people wrote, so its parsers are fuzzed (#525). Three
[cargo-fuzz](https://rust-fuzz.github.io/book/cargo-fuzz.html) targets in
`fuzz/`, whose bodies live in `simulator/src/fuzzing.rs`:

| Target       | Input                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `framing`    | arbitrary bytes into the NDJSON line reader                                                                                 |
| `dispatch`   | arbitrary lines into the envelope dispatcher, after the handshake, with a stub ledger (every fetch finds the stream closed) |
| `xdr_params` | arbitrary bytes as every request parameter that decodes XDR, in one of the lanes (the first byte picks)                     |

cargo-fuzz needs a nightly toolchain:

```bash
rustup toolchain install nightly
cargo install cargo-fuzz
cd sandbox
cargo +nightly fuzz run framing -- -max_total_time=60
cargo +nightly fuzz run dispatch -- -max_total_time=60
cargo +nightly fuzz run xdr_params -- -max_total_time=60
```

A crash lands in `fuzz/artifacts/<target>/`; replay it with
`cargo +nightly fuzz run <target> fuzz/artifacts/<target>/<file>`, fix it, and add
the input as a regression in `simulator/tests/fuzz_smoke.rs`. The seed corpus
(`fuzz/corpus/`) is built from the protocol transcripts by
`node fuzz/build-corpus.mjs`.

On stable, `cargo test` runs every target over the corpus plus a few thousand
mutations (`simulator/tests/fuzz_smoke.rs`). CI runs each target for 60 s on
pull requests that touch `sandbox/`, and 10 minutes each weekly, keeping the
crashes as an artifact (`.github/workflows/fuzz.yml`).

All XDR the simulator decodes goes through one helper per lane, `decode_xdr` and
`xdr_reader` in `simulator/src/lanes/host_lane.rs`, under `DECODE_LIMITS`: depth
500 (the host's own) and the protocol's largest line in length.
`simulator/tests/xdr_decode_sites.rs` fails on any other decode. The first
finding was this: decoding with no depth limit, an `ScVal` nested 100,000 deep
overflowed the stack and killed the process.

## Version output

```text
$ sandbox/target/release/signet-simulator --version
signet-simulator 0.1.0 (commit 9b0764e496ad) protocol 1 lanes 28,29,30
```

The commit comes from an override variable read by `simulator/build.rs` if
set, then from git, and is `unknown` when neither is available (for example a
build from a source tarball).

## Pins

- `sandbox/rust-toolchain.toml` pins the toolchain; `rustup` installs it on
  first use.
- One host per ledger protocol: `soroban-env-host` and `soroban-simulation`
  are pinned per lane, as renamed dependencies (`soroban-env-host-p28` /
  `-p29` at `=N.0.2`, `-p30` at `=30.0.1`), the way stellar-core links one host
  per protocol. A production host only runs at its own protocol, so the binary
  carries the current protocol (30: testnet since 2026-11-03, mainnet since
  2026-11-23) and the two before it (28 is due to be retired, #1211). Bump a
  lane's pins together, deliberately.
- Each lane also pins `soroban-env-common` (`soroban-env-common-p28` /
  `-p29` / `-p30`, the same version as its host) with `features = ["serde"]`:
  `read_snapshot` deserializes `stellar snapshot create`'s JSON through the
  lane's own XDR types, so a lane without that pin doesn't build.

## Lanes

Each lane is a feature, all on by default: `lane-p28`, `lane-p29`, `lane-p30`.
A contributor can build one lane for speed:

```sh
cargo test --no-default-features --features lane-p30
```

CI builds every lane that way too (#1193): the `sandbox-lanes` job runs
`cargo clippy -- -D warnings` and `cargo test` with each lane in
`simulator/lanes.toml` alone, so code gated on two lanes, or on one, cannot
break a single-lane build unnoticed. A test that depends on which lanes are
built is gated on them with `cfg(feature = ...)`, or reads them from
`LaneRegistry::builtin()`. The benchmarks run on the newest lane alone.

Size, linux x64 release, stripped: three lanes 15,680,072 bytes. The first
measurements (#593) were 10,437,224 for two lanes and 6,808,440 for protocol 28
alone. CI's `signet-simulator size budget` job fails above 19,600,090 bytes (the
three-lane measurement plus 25%).

`simulator/src/lanes/p28/mod.rs`, `p29/mod.rs` and `p30/mod.rs` alias their own
pinned host and `include!` the shared `lanes/host_lane.rs` (and `lanes/spec_impl.rs`), so
every lane runs the same code and the same tests; `tests/simulate.rs` runs its
suite once per lane.

`simulator/lanes.toml` is the single source of truth for the lanes (#591): each
lane's protocol and the `soroban-env-host` and `soroban-simulation` releases it
links. `build.rs` refuses to build when the pins in `Cargo.toml` disagree with
it (`tests/lanes_manifest.rs` covers the check), and the weekly protocol check
(#592) compares live networks against its newest lane.

### Adding a protocol lane

When a network announces protocol N:

1. Add `soroban-env-host-pN`, `soroban-simulation-pN` and
   `soroban-env-common-pN` (with `features = ["serde"]`, which the ledger
   snapshot reader needs) pins to `sandbox/Cargo.toml`, and a `lane-pN`
   feature to `simulator/Cargo.toml` that enables all three, on by default.
2. Add the `[[lane]]` to `simulator/lanes.toml` with the same versions.
3. Add `simulator/src/lanes/pN/mod.rs` and its entry in `lanes/mod.rs`'s
   `BUILTIN`.
4. Drop the oldest lane once no supported network runs it: its pins, feature,
   module, `BUILTIN` entry and `lanes.toml` entry together.
5. Regenerate the goldens and transcripts the new host changes
   (`UPDATE_GOLDEN=1 cargo test`, `sandbox/protocol/transcripts`), and the
   registry goldens (`docs/SANDBOX.md`, "Registry goldens").
6. Update the protocol numbers in this file and in `docs/SANDBOX.md`,
   "Protocol support", and check the size budget.

### Retiring lane p28

No public network has run protocol 28 since October 2026. Remove together: the pins in
`sandbox/Cargo.toml`, the `lane-p28` feature, `simulator/src/lanes/p28/`, its `BUILTIN` entry and
its `lanes.toml` entry. These still depend on the lane and must move to a newer one first:

- the `lane-p28` gates in `simulator/src/simulate.rs` and `simulator/tests/simulate.rs`;
- the fuzzing that alternates protocols 28 and 29;
- the committed bundle `sandbox/fixtures/bundles/registry-count.json`;
- the `lane p28` text in `docs/SANDBOX.md` and the tutorial.

- `sandbox/Cargo.lock` is committed and CI builds with `--locked`.
