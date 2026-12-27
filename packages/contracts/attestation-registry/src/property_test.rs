#![cfg(test)]
//! Property tests for the Attestation Registry.
//!
//! The unit tests in `test.rs` pin down known cases; this module states the
//! rules those cases are examples of and lets proptest look for a
//! counter-example. Two rules are covered:
//!
//!   1. **`attest` accepts exactly the attestations its rules allow**, checked
//!      against an oracle written from the documented rules, and never panics
//!      on the rest.
//!   2. **`get` always matches a model of every write.** Records and the
//!      per-hash index are stored apart, and `attest`, `revoke`, suspension and
//!      eviction each touch them differently. A path that forgets one of the two
//!      makes `get` silently wrong, so a plain-Rust model is compared with the
//!      contract after every call, the failing ones included. It runs twice:
//!      from an empty registry, and on a hash whose index is nearly full, where
//!      the verifier cap and eviction come into play.

extern crate std;

use super::*;
use identity_registry::{IdentityRegistry, IdentityRegistryClient};
use proptest::{prelude::*, sample::Index};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger},
    Address, Env, String,
};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::vec::Vec as StdVec;

/// A test `Env` with snapshot capture switched off.
///
/// The SDK writes a `test_snapshots/{test}.N.json` file per `Env` dropped in a
/// test. That is right for the fixed unit tests, whose snapshots are committed,
/// and wrong here, where it would write a file per generated case, differing on
/// every run.
fn env() -> Env {
    Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

/// A registry wired to a real identity registry, with every auth mocked.
struct Registry {
    env: Env,
    client: AttestationRegistryClient<'static>,
    identity: IdentityRegistryClient<'static>,
}

impl Registry {
    fn new() -> Self {
        let env = env();
        env.mock_all_auths();
        let identity = IdentityRegistryClient::new(&env, &env.register(IdentityRegistry, ()));
        let client = AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, ()));
        let admin = Address::generate(&env);
        identity.initialize(&admin);
        client.initialize(&admin, &identity.address);
        Self {
            env,
            client,
            identity,
        }
    }

    fn string(&self, s: &str) -> String {
        String::from_str(&self.env, s)
    }

    fn hash(&self, byte: usize) -> BytesN<32> {
        BytesN::from_array(&self.env, &[byte as u8; 32])
    }

    /// A fresh wallet that holds `handle` but is not a verifier yet.
    fn holder(&self, handle: &str) -> Address {
        let wallet = Address::generate(&self.env);
        self.identity.claim(&self.string(handle), &wallet);
        wallet
    }
}

fn any_method() -> impl Strategy<Value = Method> {
    prop_oneof![
        Just(Method::Sep58Rebuild),
        Just(Method::Sep55Attestation),
        Just(Method::OutOfBand),
        Just(Method::UpgradeCheck),
    ]
}

// ── 1. attestation validation ─────────────────────────────────────────────

fn any_verdict() -> impl Strategy<Value = Verdict> {
    prop_oneof![
        Just(Verdict::Verified),
        Just(Verdict::Mismatch),
        Just(Verdict::Unreproducible),
        Just(Verdict::Error),
        Just(Verdict::Passed),
        Just(Verdict::Failed),
    ]
}

/// A field length, with the region around the 256-byte cap drawn often enough
/// that an off-by-one there cannot hide.
fn any_len() -> impl Strategy<Value = usize> {
    prop_oneof![0usize..=256, Just(256usize), Just(257usize), 257usize..1024]
}

/// Every rule from the doc comment on `attest` that these inputs break.
///
/// Written from the rules rather than from `validate_attestation`: an oracle
/// that shares the implementation's bug agrees with it. The rules do not say
/// which error wins when several are broken, so neither does this.
fn broken_rules(
    method: Method,
    verdict: Verdict,
    reason: u32,
    has_bundle: bool,
    source_uri_len: usize,
    build_image_len: usize,
) -> StdVec<Error> {
    let mut broken = StdVec::new();
    let allowed = match method {
        Method::UpgradeCheck => [Verdict::Passed, Verdict::Failed].contains(&verdict),
        Method::Sep58Rebuild | Method::Sep55Attestation | Method::OutOfBand => [
            Verdict::Verified,
            Verdict::Mismatch,
            Verdict::Unreproducible,
            Verdict::Error,
        ]
        .contains(&verdict),
    };
    if !allowed {
        broken.push(Error::VerdictNotAllowed);
    }
    if method == Method::UpgradeCheck && !has_bundle {
        broken.push(Error::BundleHashRequired);
    }
    let reason_fits = match verdict {
        Verdict::Verified | Verdict::Passed => reason == 0,
        Verdict::Mismatch | Verdict::Unreproducible | Verdict::Error | Verdict::Failed => {
            reason != 0
        }
    };
    if !reason_fits {
        broken.push(Error::InvalidReason);
    }
    if source_uri_len > 256 || build_image_len > 256 {
        broken.push(Error::FieldTooLong);
    }
    broken
}

proptest! {
    /// `attest` stores the attestation unchanged when it breaks no rule, and
    /// otherwise fails with the error of a rule it breaks and stores nothing. A
    /// panic would come back as `Err(Err(_))`, which is neither.
    #[test]
    fn attest_accepts_exactly_what_the_rules_allow(
        method in any_method(),
        verdict in any_verdict(),
        reason in prop_oneof![Just(0u32), any::<u32>()],
        has_bundle in any::<bool>(),
        has_source_sha256 in any::<bool>(),
        source_uri_len in any_len(),
        build_image_len in any_len(),
    ) {
        let r = Registry::new();
        let verifier = r.holder("alice");
        r.client.register_verifier(&verifier, &r.string("alice"));
        let att = Attestation {
            wasm_hash: r.hash(1),
            method,
            result: verdict,
            source_uri: r.string(&"u".repeat(source_uri_len)),
            source_sha256: has_source_sha256.then(|| r.hash(2)),
            build_image: r.string(&"i".repeat(build_image_len)),
            reason,
            bundle_hash: has_bundle.then(|| r.hash(3)),
        };

        let res = r.client.try_attest(&verifier, &att);

        let broken = broken_rules(
            method, verdict, reason, has_bundle, source_uri_len, build_image_len,
        );
        let stored: StdVec<Attestation> =
            r.client.get(&r.hash(1)).iter().map(|record| record.attestation).collect();
        if broken.is_empty() {
            prop_assert_eq!(res, Ok(Ok(())));
            prop_assert_eq!(stored, std::vec![att]);
        } else {
            prop_assert!(
                matches!(&res, Err(Ok(error)) if broken.contains(error)),
                "got {:?}, expected one of {:?}",
                res,
                broken
            );
            prop_assert!(stored.is_empty());
        }
    }
}

// ── 2. get matches a model of every write ─────────────────────────────────

/// Verifiers and wasm hashes the generated calls draw from. Small on purpose:
/// the interesting cases are collisions.
const POOL: usize = 4;
const HASHES: usize = 3;
/// Verifiers already in hash 0's index in the property about the cap. They leave
/// two places for the pool to compete for. Without them four verifiers could
/// never reach the cap, so `TooManyVerifiers` and eviction would go untested.
const FILLERS: usize = MAX_VERIFIERS_PER_HASH as usize - 2;

/// What is wrong with a generated attestation, if anything. One flaw at most,
/// so that the expected error is a single one.
#[derive(Debug, Clone, Copy)]
enum Flaw {
    WrongVerdict,
    ReasonOnSuccess,
    LongSourceUri,
}

/// One call. Verifiers, handles and hashes are positions in their pools;
/// verifier `n` holds handle `n`.
#[derive(Debug, Clone, Copy)]
enum Op {
    Register {
        verifier: usize,
        handle: usize,
    },
    Attest {
        verifier: usize,
        hash: usize,
        method: Method,
        flaw: Option<Flaw>,
    },
    Revoke {
        verifier: usize,
        hash: usize,
        method: Method,
    },
    Suspend {
        verifier: usize,
    },
    Unsuspend {
        verifier: usize,
    },
}

fn any_flaw() -> impl Strategy<Value = Option<Flaw>> {
    prop_oneof![
        9 => Just(None),
        1 => prop_oneof![
            Just(Flaw::WrongVerdict),
            Just(Flaw::ReasonOnSuccess),
            Just(Flaw::LongSourceUri),
        ]
        .prop_map(Some),
    ]
}

impl Op {
    /// The same call on another record. Calls that name no record are unchanged.
    fn on(self, (verifier, hash, method): (usize, usize, Method)) -> Self {
        match self {
            Op::Attest { flaw, .. } => Op::Attest {
                verifier,
                hash,
                method,
                flaw,
            },
            Op::Revoke { .. } => Op::Revoke {
                verifier,
                hash,
                method,
            },
            other => other,
        }
    }
}

fn any_op() -> impl Strategy<Value = Op> {
    // `any_ops` picks the record each `Attest` and `Revoke` is about.
    let (verifier, hash, method) = (0, 0, Method::Sep58Rebuild);
    prop_oneof![
        1 => (0..POOL).prop_map(|n| Op::Register { verifier: n, handle: n }),
        1 => (0..POOL, 0..POOL)
            .prop_map(|(verifier, handle)| Op::Register { verifier, handle }),
        10 => any_flaw().prop_map(move |flaw| Op::Attest { verifier, hash, method, flaw }),
        4 => Just(Op::Revoke { verifier, hash, method }),
        3 => (0..POOL).prop_map(|verifier| Op::Suspend { verifier }),
        2 => (0..POOL).prop_map(|verifier| Op::Unsuspend { verifier }),
    ]
}

/// Fewer than `max` calls, on records drawn from `records` different
/// (verifier, hash, method) triples of the first `hashes` hashes.
///
/// Sharing a few triples is what makes the calls meet. Drawn independently, a
/// `Revoke` would find one of the 48 possible records so rarely that a broken
/// `revoke` goes unnoticed.
fn any_ops(hashes: usize, records: Range<usize>, max: usize) -> impl Strategy<Value = StdVec<Op>> {
    (
        proptest::collection::vec((0..POOL, 0..hashes, any_method()), records),
        proptest::collection::vec((any_op(), any::<Index>()), 1..max),
    )
        .prop_map(|(records, ops)| {
            ops.into_iter()
                .map(|(op, record)| op.on(*record.get(&records)))
                .collect()
        })
}

/// What the contract should hold. Verifiers `0..POOL` are the pool, the ones
/// after it the fillers.
#[derive(Default)]
struct Model {
    registered: BTreeSet<usize>,
    suspended: BTreeSet<usize>,
    /// (hash, verifier, method) -> latest record. Outlives eviction from the
    /// index, as in the contract, so an evicted verdict can still be revoked.
    records: BTreeMap<(usize, usize, u32), AttestationRecord>,
    /// Per hash, first attestation first.
    index: [StdVec<(usize, Method)>; HASHES],
}

impl Model {
    fn register(&mut self, verifier: usize, handle: usize) -> Result<(), Error> {
        if self.suspended.contains(&verifier) {
            return Err(Error::VerifierSuspended);
        }
        if handle != verifier {
            return Err(Error::HandleNotBound);
        }
        self.registered.insert(verifier);
        Ok(())
    }

    fn attest(
        &mut self,
        verifier: usize,
        hash: usize,
        flaw: Option<Flaw>,
        record: AttestationRecord,
    ) -> Result<(), Error> {
        if !self.registered.contains(&verifier) {
            return Err(Error::VerifierNotRegistered);
        }
        if self.suspended.contains(&verifier) {
            return Err(Error::VerifierSuspended);
        }
        match flaw {
            Some(Flaw::WrongVerdict) => return Err(Error::VerdictNotAllowed),
            Some(Flaw::ReasonOnSuccess) => return Err(Error::InvalidReason),
            Some(Flaw::LongSourceUri) => return Err(Error::FieldTooLong),
            None => {}
        }

        let cap = MAX_VERIFIERS_PER_HASH as usize;
        let method = record.attestation.method;
        if !self.verifiers_of(hash).contains(&verifier) && self.verifiers_of(hash).len() == cap {
            let suspended = &self.suspended;
            self.index[hash].retain(|(v, _)| !suspended.contains(v));
            if self.verifiers_of(hash).len() == cap {
                return Err(Error::TooManyVerifiers);
            }
        }
        if !self.index[hash].contains(&(verifier, method)) {
            self.index[hash].push((verifier, method));
        }
        self.records.insert((hash, verifier, method as u32), record);
        Ok(())
    }

    fn revoke(&mut self, verifier: usize, hash: usize, method: Method) -> Result<(), Error> {
        self.records
            .remove(&(hash, verifier, method as u32))
            .ok_or(Error::AttestationNotFound)?;
        self.index[hash].retain(|entry| *entry != (verifier, method));
        Ok(())
    }

    fn suspend(&mut self, verifier: usize) -> Result<(), Error> {
        if !self.registered.contains(&verifier) {
            return Err(Error::VerifierNotRegistered);
        }
        if !self.suspended.insert(verifier) {
            return Err(Error::AlreadySuspended);
        }
        Ok(())
    }

    fn unsuspend(&mut self, verifier: usize) -> Result<(), Error> {
        if !self.suspended.remove(&verifier) {
            return Err(Error::NotSuspended);
        }
        Ok(())
    }

    fn verifiers_of(&self, hash: usize) -> BTreeSet<usize> {
        self.index[hash].iter().map(|(v, _)| *v).collect()
    }

    fn get(&self, hash: usize) -> StdVec<AttestationRecord> {
        self.index[hash]
            .iter()
            .filter(|(v, _)| !self.suspended.contains(v))
            .map(|(v, method)| self.records[&(hash, *v, *method as u32)].clone())
            .collect()
    }
}

/// The registry under test, its model, and the names of the verifiers in both.
struct World {
    r: Registry,
    model: Model,
    wallets: StdVec<Address>,
    handles: StdVec<String>,
}

impl World {
    /// The pool's wallets all hold their handles, and the first `registered` of
    /// them are verifiers.
    fn new(registered: usize) -> Self {
        let r = Registry::new();
        let names: StdVec<_> = (0..POOL).map(|n| std::format!("verifier-{n}")).collect();
        let mut world = Self {
            wallets: names.iter().map(|name| r.holder(name)).collect(),
            handles: names.iter().map(|name| r.string(name)).collect(),
            model: Model::default(),
            r,
        };
        for verifier in 0..registered {
            let (actual, _) = world.apply(Op::Register {
                verifier,
                handle: verifier,
            });
            assert_eq!(actual, Ok(Ok(())));
        }
        world
    }

    /// As `new`, with the whole pool registered and the index of hash 0 full: `FILLERS`
    /// other verifiers, then the first two of the pool.
    ///
    /// The fillers never make a call of their own, so they are written straight
    /// to storage: going through `attest` for each would take most of the test's
    /// running time.
    fn crowded() -> Self {
        let mut world = Self::new(POOL);

        let method = Method::Sep58Rebuild;
        let attestation = world.attestation(0, method, None);
        for filler in POOL..POOL + FILLERS {
            let record = AttestationRecord {
                verifier: Address::generate(&world.r.env),
                handle: world.r.string("filler"),
                attestation: attestation.clone(),
                ledger: world.r.env.ledger().sequence(),
            };
            world.wallets.push(record.verifier.clone());
            world.model.index[0].push((filler, method));
            world
                .model
                .records
                .insert((0, filler, method as u32), record);
        }
        let env = &world.r.env;
        env.as_contract(&world.r.client.address, || {
            let hash = world.r.hash(0);
            let storage = env.storage().persistent();
            let mut index = Vec::new(env);
            for record in world.model.records.values() {
                index.push_back((record.verifier.clone(), method));
                storage.set(
                    &DataKey::Record(hash.clone(), record.verifier.clone(), method),
                    record,
                );
            }
            storage.set(&DataKey::Index(hash), &index);
        });

        for verifier in 0..MAX_VERIFIERS_PER_HASH as usize - FILLERS {
            let (actual, _) = world.apply(Op::Attest {
                verifier,
                hash: 0,
                method,
                flaw: None,
            });
            assert_eq!(actual, Ok(Ok(())));
        }
        world
    }

    /// An attestation that differs from every earlier one, so a stale record
    /// cannot pass for the latest.
    fn attestation(&self, hash: usize, method: Method, flaw: Option<Flaw>) -> Attestation {
        let is_upgrade = method == Method::UpgradeCheck;
        let mut att = Attestation {
            wasm_hash: self.r.hash(hash),
            method,
            result: if is_upgrade {
                Verdict::Passed
            } else {
                Verdict::Verified
            },
            source_uri: self
                .r
                .string(&std::format!("source-{}", self.r.env.ledger().sequence())),
            source_sha256: None,
            build_image: self.r.string("image"),
            reason: 0,
            bundle_hash: is_upgrade.then(|| self.r.hash(9)),
        };
        match flaw {
            Some(Flaw::WrongVerdict) if is_upgrade => att.result = Verdict::Verified,
            Some(Flaw::WrongVerdict) => att.result = Verdict::Passed,
            Some(Flaw::ReasonOnSuccess) => att.reason = 1,
            Some(Flaw::LongSourceUri) => att.source_uri = self.r.string(&"u".repeat(257)),
            None => {}
        }
        att
    }

    /// Make one call on the contract and on the model, one ledger after the
    /// last. Returns what the contract said, then what the model expects.
    #[allow(clippy::type_complexity)]
    fn apply(
        &mut self,
        op: Op,
    ) -> (
        Result<Result<(), soroban_sdk::ConversionError>, Result<Error, soroban_sdk::InvokeError>>,
        Result<(), Error>,
    ) {
        let ledger = self.r.env.ledger().sequence() + 1;
        self.r.env.ledger().set_sequence_number(ledger);
        let client = &self.r.client;
        match op {
            Op::Register { verifier, handle } => (
                client.try_register_verifier(&self.wallets[verifier], &self.handles[handle]),
                self.model.register(verifier, handle),
            ),
            Op::Attest {
                verifier,
                hash,
                method,
                flaw,
            } => {
                let attestation = self.attestation(hash, method, flaw);
                let actual = client.try_attest(&self.wallets[verifier], &attestation);
                let record = AttestationRecord {
                    verifier: self.wallets[verifier].clone(),
                    handle: self.handles[verifier].clone(),
                    attestation,
                    ledger,
                };
                (actual, self.model.attest(verifier, hash, flaw, record))
            }
            Op::Revoke {
                verifier,
                hash,
                method,
            } => (
                client.try_revoke(&self.wallets[verifier], &self.r.hash(hash), &method),
                self.model.revoke(verifier, hash, method),
            ),
            Op::Suspend { verifier } => (
                client.try_suspend_verifier(&self.wallets[verifier]),
                self.model.suspend(verifier),
            ),
            Op::Unsuspend { verifier } => (
                client.try_unsuspend_verifier(&self.wallets[verifier]),
                self.model.unsuspend(verifier),
            ),
        }
    }

    /// Make every call in `ops`, and compare the contract with the model after
    /// each one rather than only at the end, so a failure names the call that
    /// broke it.
    fn run(&mut self, ops: &[Op], page: u32) -> Result<(), TestCaseError> {
        for (step, op) in ops.iter().enumerate() {
            let (actual, expected) = self.apply(*op);
            prop_assert_eq!(
                actual,
                expected.map(Ok).map_err(Ok),
                "result of step {}: {:?}",
                step,
                op
            );
            // One contract frame for all the reads: a client call per read
            // would spend most of the test's running time on setup.
            self.r.env.as_contract(&self.r.client.address, || {
                (0..HASHES).try_for_each(|hash| {
                    self.check(hash, page).map_err(|error| {
                        TestCaseError::fail(std::format!(
                            "hash {hash} after step {step}, {op:?}: {error}"
                        ))
                    })
                })
            })?;
        }
        Ok(())
    }

    /// Compare one hash with the model. Runs inside the contract's frame.
    fn check(&self, hash: usize, page: u32) -> Result<(), TestCaseError> {
        let env = &self.r.env;
        let wasm_hash = self.r.hash(hash);
        let got: StdVec<AttestationRecord> =
            AttestationRegistry::get(env.clone(), wasm_hash.clone())
                .iter()
                .collect();
        prop_assert_eq!(&got, &self.model.get(hash), "get differs from the model");

        let index: StdVec<(Address, Method)> = AttestationRegistry::read_index(env, &wasm_hash)
            .iter()
            .collect();
        for (position, entry) in index.iter().enumerate() {
            prop_assert!(
                !index[..position].contains(entry),
                "{:?} is in the index twice",
                entry
            );
        }
        let mut distinct: StdVec<&Address> = index.iter().map(|(verifier, _)| verifier).collect();
        distinct.sort();
        distinct.dedup();
        prop_assert!(
            distinct.len() <= MAX_VERIFIERS_PER_HASH as usize,
            "{} verifiers in the index",
            distinct.len()
        );
        // Compared directly as well as through `get`, which skips an entry whose
        // record is gone and so would hide one that `revoke` left behind.
        let expected: StdVec<(Address, Method)> = self.model.index[hash]
            .iter()
            .map(|(verifier, method)| (self.wallets[*verifier].clone(), *method))
            .collect();
        prop_assert_eq!(&index, &expected, "the index differs from the model");

        // `list` positions count suspended entries, so the end is the index's
        // length and not the first short page.
        let mut listed = StdVec::new();
        for start in (0..index.len() as u32).step_by(page as usize) {
            let records =
                AttestationRegistry::list(env.clone(), wasm_hash.clone(), start, page).unwrap();
            listed.extend(records.iter());
        }
        prop_assert_eq!(listed, got, "pages of {} do not add up to get", page);
        Ok(())
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    /// After any sequence of calls, the failing ones included, every hash's
    /// `get` equals the model's: the latest record per `(verifier, method)`, in
    /// index order, without suspended verifiers. The stored index equals the
    /// model's too, holding no pair twice and no more verifiers than the cap, the pages of `list` add up to `get`,
    /// and each call returned what the model expected.
    #[test]
    fn get_matches_the_model_after_any_sequence(
        registered in 0..=POOL,
        ops in any_ops(HASHES, 1..7, 24),
        page in 1..=MAX_PAGE,
    ) {
        World::new(registered).run(&ops, page)?;
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]

    /// The same, on one hash whose index starts full: four verifiers compete for
    /// two of its places, so calls hit `TooManyVerifiers` and evict suspended
    /// verifiers.
    #[test]
    fn get_matches_the_model_around_the_verifier_cap(
        ops in any_ops(1, 4..9, 20),
        page in 1..=MAX_PAGE,
    ) {
        World::crowded().run(&ops, page)?;
    }
}
