#![cfg(test)]

extern crate std;

use super::*;
use identity_registry::{IdentityRegistry, IdentityRegistryClient};
use soroban_sdk::{
    map,
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, AuthorizedFunction, AuthorizedInvocation, Events, Ledger, MockAuth,
        MockAuthInvoke,
    },
    vec, xdr, Address, Env, IntoVal, String, Symbol, TryFromVal, Val, Vec,
};

fn last_events(env: &Env) -> Vec<(Vec<Val>, Val)> {
    let all = env.events().all();
    let mut out = Vec::new(env);
    for e in all.events() {
        match &e.body {
            xdr::ContractEventBody::V0(v0) => {
                let mut topics = Vec::new(env);
                for t in v0.topics.iter() {
                    topics.push_back(Val::try_from_val(env, t).unwrap());
                }
                let data = Val::try_from_val(env, &v0.data).unwrap();
                out.push_back((topics, data));
            }
        }
    }
    out
}

fn val_eq(env: &Env, a: &Val, b: &Val) -> bool {
    let a_xdr = xdr::ScVal::try_from_val(env, a).unwrap();
    let b_xdr = xdr::ScVal::try_from_val(env, b).unwrap();
    a_xdr == b_xdr
}

fn assert_single_event(env: &Env, expected_topics: Vec<Val>, expected_data: Val) {
    let events = last_events(env);
    assert_eq!(
        events.len(),
        1,
        "expected exactly one event to be published"
    );
    let (topics, data) = events.get(0).unwrap();
    assert_eq!(
        topics.len(),
        expected_topics.len(),
        "topics length mismatch"
    );
    for i in 0..topics.len() {
        let actual = topics.get(i).unwrap();
        let expected = expected_topics.get(i).unwrap();
        assert!(val_eq(env, &actual, &expected), "topic[{}] mismatch", i);
    }
    assert!(val_eq(env, &data, &expected_data), "event data mismatch");
}

/// Authorize the next call as `signer` and nobody else.
fn sign_only(env: &Env, signer: &Address, contract: &Address, fn_name: &str, args: Vec<Val>) {
    env.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract,
            fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

/// A registry initialized with a random admin and identity registry address.
fn setup() -> (Env, AttestationRegistryClient<'static>, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let client = AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, ()));
    let admin = Address::generate(&env);
    let identity = Address::generate(&env);
    client.initialize(&admin, &identity);
    (env, client, admin, identity)
}

// ── initialize ──────────────────────────────────────────────────────────────

#[test]
fn initialize_stores_admin_and_identity_registry() {
    let (_env, client, admin, identity) = setup();
    assert_eq!(client.admin(), admin);
    assert_eq!(client.identity_registry(), identity);
}

#[test]
fn initialize_twice_fails() {
    let (env, client, admin, identity) = setup();
    let res = client.try_initialize(&Address::generate(&env), &Address::generate(&env));
    assert_eq!(res, Err(Ok(Error::AlreadyInitialized)));
    assert_eq!(client.admin(), admin);
    assert_eq!(client.identity_registry(), identity);
}

#[test]
fn initialize_requires_admin_auth() {
    let env = Env::default();
    let client = AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, ()));
    let admin = Address::generate(&env);
    let identity = Address::generate(&env);
    let args: Vec<Val> = (admin.clone(), identity.clone()).into_val(&env);

    let other = Address::generate(&env);
    sign_only(&env, &other, &client.address, "initialize", args.clone());
    assert!(matches!(
        client.try_initialize(&admin, &identity),
        Err(Err(_))
    ));

    sign_only(&env, &admin, &client.address, "initialize", args);
    client.initialize(&admin, &identity);
    assert_eq!(client.admin(), admin);
}

#[test]
fn initialize_emits_event() {
    let (env, _client, admin, identity) = setup();
    assert_single_event(
        &env,
        vec![&env, Symbol::new(&env, "initialized").into_val(&env)],
        vec![&env, admin, identity].into_val(&env),
    );
}

#[test]
fn getters_before_initialize_fail() {
    let env = Env::default();
    let client = AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, ()));
    assert_eq!(client.try_admin(), Err(Ok(Error::NotInitialized)));
    assert_eq!(
        client.try_identity_registry(),
        Err(Ok(Error::NotInitialized))
    );
}

// ── register_verifier ───────────────────────────────────────────────────────

/// A registry wired to a real identity registry, with every auth mocked.
struct Fixture {
    env: Env,
    client: AttestationRegistryClient<'static>,
    identity: IdentityRegistryClient<'static>,
    admin: Address,
}

impl Fixture {
    fn new() -> Self {
        Self::with_env(Env::default())
    }

    /// For tests whose assertions already cover all they are about.
    fn without_snapshots() -> Self {
        Self::with_env(Env::new_with_config(
            soroban_sdk::testutils::EnvTestConfig {
                capture_snapshot_at_drop: false,
            },
        ))
    }

    fn with_env(env: Env) -> Self {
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
            admin,
        }
    }

    fn string(&self, s: &str) -> String {
        String::from_str(&self.env, s)
    }

    /// A fresh wallet that holds `handle` but is not a verifier yet.
    fn holder(&self, handle: &str) -> Address {
        let wallet = Address::generate(&self.env);
        self.identity.claim(&self.string(handle), &wallet);
        wallet
    }

    /// A fresh registered verifier named `handle`.
    fn verifier(&self, handle: &str) -> Address {
        let wallet = self.holder(handle);
        self.client.register_verifier(&wallet, &self.string(handle));
        wallet
    }

    /// `n` registered verifiers.
    fn verifiers(&self, n: u32) -> std::vec::Vec<Address> {
        (0..n)
            .map(|i| self.verifier(&std::format!("verifier-{i}")))
            .collect()
    }

    fn hash(&self, byte: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[byte; 32])
    }

    /// A valid successful attestation for `hash(1)`.
    fn att(&self, method: Method) -> Attestation {
        let is_upgrade = method == Method::UpgradeCheck;
        Attestation {
            wasm_hash: self.hash(1),
            method,
            result: if is_upgrade {
                Verdict::Passed
            } else {
                Verdict::Verified
            },
            source_uri: self.string("https://example.com/source.tar.gz"),
            source_sha256: Some(self.hash(2)),
            build_image: self.string("docker.io/stellar/stellar-cli@sha256:abc"),
            reason: 0,
            bundle_hash: is_upgrade.then(|| self.hash(3)),
        }
    }

    /// `verifier` attests `Verified` to `hash(1)` by `Sep58Rebuild`.
    fn attest(&self, verifier: &Address) {
        self.client
            .attest(verifier, &self.att(Method::Sep58Rebuild));
    }

    /// The raw index of `hash(1)`.
    fn index(&self) -> std::vec::Vec<(Address, Method)> {
        self.env.as_contract(&self.client.address, || {
            AttestationRegistry::read_index(&self.env, &self.hash(1))
                .iter()
                .collect()
        })
    }

    /// Who `get` shows for `hash(1)`, in order.
    fn shown(&self) -> std::vec::Vec<Address> {
        self.client
            .get(&self.hash(1))
            .iter()
            .map(|r| r.verifier)
            .collect()
    }
}

#[test]
fn register_verifier_happy_path() {
    let f = Fixture::new();
    let wallet = f.holder("alice");

    f.client.register_verifier(&wallet, &f.string("alice"));
    assert_single_event(
        &f.env,
        vec![
            &f.env,
            Symbol::new(&f.env, "verifier_registered").into_val(&f.env),
            wallet.into_val(&f.env),
        ],
        f.string("alice").into_val(&f.env),
    );

    f.env.as_contract(&f.client.address, || {
        let info: VerifierInfo = f
            .env
            .storage()
            .persistent()
            .get(&DataKey::Verifier(wallet.clone()))
            .unwrap();
        assert_eq!(
            info,
            VerifierInfo {
                verifier: wallet.clone(),
                handle: f.string("alice"),
                registered_ledger: f.env.ledger().sequence(),
                suspended: false,
            }
        );
        assert_eq!(AttestationRegistry::read_verifier_count(&f.env), 1);
    });
}

#[test]
fn register_verifier_rejects_unbound_handle() {
    let f = Fixture::new();
    let res = f
        .client
        .try_register_verifier(&Address::generate(&f.env), &f.string("nobody"));
    assert_eq!(res, Err(Ok(Error::HandleNotBound)));
}

#[test]
fn register_verifier_rejects_handle_owned_by_someone_else() {
    let f = Fixture::new();
    f.holder("alice");
    let res = f
        .client
        .try_register_verifier(&Address::generate(&f.env), &f.string("alice"));
    assert_eq!(res, Err(Ok(Error::HandleNotBound)));
}

#[test]
fn register_verifier_rejects_long_handle() {
    let f = Fixture::new();
    let res = f
        .client
        .try_register_verifier(&Address::generate(&f.env), &f.string(&"a".repeat(33)));
    assert_eq!(res, Err(Ok(Error::FieldTooLong)));
}

#[test]
fn register_verifier_with_bad_identity_registry() {
    // `setup` points at an address with no contract behind it.
    let (env, client, _admin, _identity) = setup();
    let res =
        client.try_register_verifier(&Address::generate(&env), &String::from_str(&env, "alice"));
    assert_eq!(res, Err(Ok(Error::IdentityRegistryUnavailable)));
}

#[test]
fn reregister_updates_handle_and_keeps_count() {
    let f = Fixture::new();
    let wallet = f.verifier("alice");
    f.identity.release(&f.string("alice"));
    f.identity.claim(&f.string("alice-2"), &wallet);

    f.client.register_verifier(&wallet, &f.string("alice-2"));

    f.env.as_contract(&f.client.address, || {
        let storage = f.env.storage().persistent();
        let info: VerifierInfo = storage.get(&DataKey::Verifier(wallet.clone())).unwrap();
        assert_eq!(info.handle, f.string("alice-2"));
        assert_eq!(AttestationRegistry::read_verifier_count(&f.env), 1);
        assert_eq!(storage.get(&DataKey::VerifierAt(0)), Some(wallet.clone()));
        assert!(!storage.has(&DataKey::VerifierAt(1)));
    });
}

#[test]
fn register_verifier_requires_verifier_auth() {
    let f = Fixture::new();
    let wallet = f.verifier("alice");
    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, wallet);
}

// ── attest ──────────────────────────────────────────────────────────────────

#[test]
fn attest_happy_path_stores_record_and_emits_event() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let att = f.att(Method::Sep58Rebuild);

    f.client.attest(&verifier, &att);
    let sym = |s: &str| Symbol::new(&f.env, s);
    let data: soroban_sdk::Map<Symbol, Val> = map![
        &f.env,
        (sym("wasm_hash"), att.wasm_hash.into_val(&f.env)),
        (sym("method"), att.method.into_val(&f.env)),
        (sym("result"), att.result.into_val(&f.env)),
        (sym("source_uri"), att.source_uri.into_val(&f.env)),
        (sym("source_sha256"), att.source_sha256.into_val(&f.env)),
        (sym("build_image"), att.build_image.into_val(&f.env)),
        (sym("reason"), att.reason.into_val(&f.env)),
        (sym("bundle_hash"), att.bundle_hash.into_val(&f.env)),
    ];
    assert_single_event(
        &f.env,
        vec![
            &f.env,
            sym("attested").into_val(&f.env),
            f.hash(1).into_val(&f.env),
            verifier.into_val(&f.env),
        ],
        data.into_val(&f.env),
    );

    f.env.as_contract(&f.client.address, || {
        let record: AttestationRecord = f
            .env
            .storage()
            .persistent()
            .get(&DataKey::Record(
                f.hash(1),
                verifier.clone(),
                Method::Sep58Rebuild,
            ))
            .unwrap();
        assert_eq!(
            record,
            AttestationRecord {
                verifier: verifier.clone(),
                handle: f.string("alice"),
                attestation: att.clone(),
                ledger: f.env.ledger().sequence(),
            }
        );
    });
}

#[test]
fn attest_overwrites_latest_for_same_triple() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);

    f.env.ledger().set_sequence_number(100);
    let mut att = f.att(Method::Sep58Rebuild);
    att.result = Verdict::Mismatch;
    att.reason = 203;
    f.client.attest(&verifier, &att);

    assert_eq!(f.index(), [(verifier.clone(), Method::Sep58Rebuild)]);
    f.env.as_contract(&f.client.address, || {
        let record: AttestationRecord = f
            .env
            .storage()
            .persistent()
            .get(&DataKey::Record(f.hash(1), verifier, Method::Sep58Rebuild))
            .unwrap();
        assert_eq!(record.attestation, att);
        assert_eq!(record.ledger, 100);
    });
}

#[test]
fn same_verifier_two_methods_keeps_both() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.client.attest(&verifier, &f.att(Method::Sep58Rebuild));
    f.client.attest(&verifier, &f.att(Method::Sep55Attestation));

    assert_eq!(
        f.index(),
        [
            (verifier.clone(), Method::Sep58Rebuild),
            (verifier.clone(), Method::Sep55Attestation),
        ]
    );
    f.env.as_contract(&f.client.address, || {
        for method in [Method::Sep58Rebuild, Method::Sep55Attestation] {
            let record: AttestationRecord = f
                .env
                .storage()
                .persistent()
                .get(&DataKey::Record(f.hash(1), verifier.clone(), method))
                .unwrap();
            assert_eq!(record.attestation.method, method);
        }
    });
}

#[test]
fn attest_by_unregistered_verifier_fails() {
    let f = Fixture::new();
    let res = f
        .client
        .try_attest(&f.holder("alice"), &f.att(Method::Sep58Rebuild));
    assert_eq!(res, Err(Ok(Error::VerifierNotRegistered)));
}

#[test]
fn attest_after_handle_released_fails() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.identity.release(&f.string("alice"));
    let res = f.client.try_attest(&verifier, &f.att(Method::Sep58Rebuild));
    assert_eq!(res, Err(Ok(Error::HandleNotBound)));
}

#[test]
fn upgrade_check_requires_bundle_hash() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let mut att = f.att(Method::UpgradeCheck);
    f.client.attest(&verifier, &att);

    att.bundle_hash = None;
    let res = f.client.try_attest(&verifier, &att);
    assert_eq!(res, Err(Ok(Error::BundleHashRequired)));
}

#[test]
fn passed_failed_only_for_upgrade_check() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    for method in [
        Method::Sep58Rebuild,
        Method::Sep55Attestation,
        Method::OutOfBand,
        Method::UpgradeCheck,
    ] {
        for result in [
            Verdict::Verified,
            Verdict::Mismatch,
            Verdict::Unreproducible,
            Verdict::Error,
            Verdict::Passed,
            Verdict::Failed,
        ] {
            let mut att = f.att(method);
            att.result = result;
            att.reason = match result {
                Verdict::Verified | Verdict::Passed => 0,
                _ => 101,
            };
            let allowed = (method == Method::UpgradeCheck)
                == matches!(result, Verdict::Passed | Verdict::Failed);
            let expected = if allowed {
                Ok(Ok(()))
            } else {
                Err(Ok(Error::VerdictNotAllowed))
            };
            assert_eq!(
                f.client.try_attest(&verifier, &att),
                expected,
                "{method:?} with {result:?}"
            );
        }
    }
}

#[test]
fn verified_with_nonzero_reason_fails() {
    let f = Fixture::new();
    let mut att = f.att(Method::Sep58Rebuild);
    att.reason = 1;
    let res = f.client.try_attest(&f.verifier("alice"), &att);
    assert_eq!(res, Err(Ok(Error::InvalidReason)));
}

#[test]
fn mismatch_with_zero_reason_fails() {
    let f = Fixture::new();
    let mut att = f.att(Method::Sep58Rebuild);
    att.result = Verdict::Mismatch;
    let res = f.client.try_attest(&f.verifier("alice"), &att);
    assert_eq!(res, Err(Ok(Error::InvalidReason)));
}

#[test]
fn long_source_uri_fails() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let mut att = f.att(Method::Sep58Rebuild);
    att.source_uri = f.string(&"a".repeat(256));
    f.client.attest(&verifier, &att);
    att.source_uri = f.string(&"a".repeat(257));
    let res = f.client.try_attest(&verifier, &att);
    assert_eq!(res, Err(Ok(Error::FieldTooLong)));
}

#[test]
fn long_build_image_fails() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let mut att = f.att(Method::Sep58Rebuild);
    att.build_image = f.string(&"a".repeat(256));
    f.client.attest(&verifier, &att);
    att.build_image = f.string(&"a".repeat(257));
    let res = f.client.try_attest(&verifier, &att);
    assert_eq!(res, Err(Ok(Error::FieldTooLong)));
}

#[test]
fn index_cap_counts_distinct_verifiers() {
    let f = Fixture::new();
    let verifiers = f.verifiers(MAX_VERIFIERS_PER_HASH + 1);
    let (last, present) = verifiers.split_last().unwrap();
    for verifier in present {
        f.attest(verifier);
    }

    let res = f.client.try_attest(last, &f.att(Method::Sep58Rebuild));
    assert_eq!(res, Err(Ok(Error::TooManyVerifiers)));

    f.client.attest(&present[0], &f.att(Method::OutOfBand));
    f.attest(&present[0]);
    assert_eq!(f.index().len() as u32, MAX_VERIFIERS_PER_HASH + 1);
}

#[test]
fn attest_requires_verifier_auth() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let att = f.att(Method::Sep58Rebuild);
    f.client.attest(&verifier, &att);

    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, verifier);
    let soroban_sdk::testutils::AuthorizedFunction::Contract((contract, name, args)) =
        &auths[0].1.function
    else {
        panic!("expected a contract call");
    };
    assert_eq!(contract, &f.client.address);
    assert_eq!(name, &Symbol::new(&f.env, "attest"));
    assert_eq!(args.len(), 2);
    assert!(val_eq(&f.env, &args.get(1).unwrap(), &att.into_val(&f.env)));
}

// ── reads ───────────────────────────────────────────────────────────────────

#[test]
fn get_unknown_hash_is_empty() {
    let f = Fixture::new();
    assert!(f.client.get(&f.hash(9)).is_empty());
}

#[test]
fn get_returns_all_verifiers_in_index_order() {
    let f = Fixture::new();
    let v = f.verifiers(3);
    for i in [2, 0, 1] {
        f.attest(&v[i]);
    }
    assert_eq!(f.shown(), [v[2].clone(), v[0].clone(), v[1].clone()]);
}

#[test]
fn get_returns_one_record_per_method() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.client.attest(&verifier, &f.att(Method::Sep58Rebuild));
    f.client.attest(&verifier, &f.att(Method::OutOfBand));

    let records = f.client.get(&f.hash(1));
    assert_eq!(records.len(), 2);
    assert_eq!(
        records.get(0).unwrap().attestation,
        f.att(Method::Sep58Rebuild)
    );
    assert_eq!(
        records.get(1).unwrap().attestation,
        f.att(Method::OutOfBand)
    );
}

#[test]
fn get_by_returns_latest() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);
    let mut att = f.att(Method::Sep58Rebuild);
    att.result = Verdict::Unreproducible;
    att.reason = 205;
    f.client.attest(&verifier, &att);

    let record = f
        .client
        .get_by(&f.hash(1), &verifier, &Method::Sep58Rebuild)
        .unwrap();
    assert_eq!(record.attestation, att);
    assert_eq!(
        f.client.get_by(&f.hash(1), &verifier, &Method::OutOfBand),
        None
    );
}

#[test]
fn list_pages_concatenate_to_get() {
    let f = Fixture::new();
    for verifier in f.verifiers(5) {
        f.attest(&verifier);
    }
    let mut joined = Vec::new(&f.env);
    for start in [0, 2, 4] {
        joined.append(&f.client.list(&f.hash(1), &start, &2));
    }
    assert_eq!(joined.len(), 5);
    assert_eq!(joined, f.client.get(&f.hash(1)));
}

#[test]
fn list_limit_over_max_fails() {
    let f = Fixture::new();
    assert!(f.client.list(&f.hash(1), &0, &MAX_PAGE).is_empty());
    assert_eq!(
        f.client.try_list(&f.hash(1), &0, &(MAX_PAGE + 1)),
        Err(Ok(Error::PageTooLarge))
    );
    assert_eq!(
        f.client.try_list_verifiers(&0, &(MAX_PAGE + 1)),
        Err(Ok(Error::PageTooLarge))
    );
}

#[test]
fn list_start_past_end_is_empty() {
    let f = Fixture::new();
    f.attest(&f.verifier("alice"));
    for start in [1, 2, u32::MAX] {
        assert!(f.client.list(&f.hash(1), &start, &MAX_PAGE).is_empty());
        assert!(f.client.list_verifiers(&start, &MAX_PAGE).is_empty());
    }
}

#[test]
fn list_verifiers_pages_all_registered() {
    let f = Fixture::new();
    let v = f.verifiers(5);
    assert_eq!(f.client.verifier_count(), 5);

    let mut listed = std::vec::Vec::new();
    for start in [0, 2, 4] {
        for info in f.client.list_verifiers(&start, &2).iter() {
            assert_eq!(f.client.get_verifier(&info.verifier), Some(info.clone()));
            listed.push(info.verifier);
        }
    }
    assert_eq!(listed, v);
    assert_eq!(f.client.get_verifier(&Address::generate(&f.env)), None);
}

#[test]
fn reads_need_no_auth() {
    let env = Env::default();
    let identity = IdentityRegistryClient::new(&env, &env.register(IdentityRegistry, ()));
    let client = AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, ()));
    let admin = Address::generate(&env);
    let alice = Address::generate(&env);
    let handle = String::from_str(&env, "alice");
    let hash = BytesN::from_array(&env, &[1; 32]);
    let att = Attestation {
        wasm_hash: hash.clone(),
        method: Method::Sep58Rebuild,
        result: Verdict::Verified,
        source_uri: String::from_str(&env, ""),
        source_sha256: None,
        build_image: String::from_str(&env, ""),
        reason: 0,
        bundle_hash: None,
    };

    let args = (admin.clone(),).into_val(&env);
    sign_only(&env, &admin, &identity.address, "initialize", args);
    identity.initialize(&admin);
    let args = (admin.clone(), identity.address.clone()).into_val(&env);
    sign_only(&env, &admin, &client.address, "initialize", args);
    client.initialize(&admin, &identity.address);
    let args = (handle.clone(), alice.clone()).into_val(&env);
    sign_only(&env, &alice, &identity.address, "claim", args);
    identity.claim(&handle, &alice);
    let args = (alice.clone(), handle.clone()).into_val(&env);
    sign_only(&env, &alice, &client.address, "register_verifier", args);
    client.register_verifier(&alice, &handle);
    let args = (alice.clone(), att.clone()).into_val(&env);
    sign_only(&env, &alice, &client.address, "attest", args);
    client.attest(&alice, &att);
    env.set_auths(&[]);

    assert_eq!(client.get(&hash).len(), 1);
    assert!(env.auths().is_empty());
    assert!(client.get_by(&hash, &alice, &att.method).is_some());
    assert!(env.auths().is_empty());
    assert_eq!(client.list(&hash, &0, &1).len(), 1);
    assert!(env.auths().is_empty());
    assert!(client.get_verifier(&alice).is_some());
    assert!(env.auths().is_empty());
    assert_eq!(client.verifier_count(), 1);
    assert!(env.auths().is_empty());
    assert_eq!(client.list_verifiers(&0, &1).len(), 1);
    assert!(env.auths().is_empty());
}

// ── revoke ──────────────────────────────────────────────────────────────────

#[test]
fn revoke_removes_record_and_index_entry() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);

    f.client
        .revoke(&verifier, &f.hash(1), &Method::Sep58Rebuild);

    assert!(f.shown().is_empty());
    f.env.as_contract(&f.client.address, || {
        let storage = f.env.storage().persistent();
        assert!(!storage.has(&DataKey::Index(f.hash(1))));
        assert!(!storage.has(&DataKey::Record(f.hash(1), verifier, Method::Sep58Rebuild)));
    });
}

#[test]
fn revoke_one_method_keeps_the_verifiers_other_methods() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.client.attest(&verifier, &f.att(Method::Sep58Rebuild));
    f.client.attest(&verifier, &f.att(Method::OutOfBand));

    f.client
        .revoke(&verifier, &f.hash(1), &Method::Sep58Rebuild);

    let records = f.client.get(&f.hash(1));
    assert_eq!(records.len(), 1);
    assert_eq!(
        records.get(0).unwrap().attestation.method,
        Method::OutOfBand
    );
}

#[test]
fn revoke_keeps_other_verifiers_order() {
    let f = Fixture::new();
    let v = f.verifiers(4);
    for verifier in &v {
        f.attest(verifier);
    }
    f.client.revoke(&v[1], &f.hash(1), &Method::Sep58Rebuild);
    assert_eq!(f.shown(), [v[0].clone(), v[2].clone(), v[3].clone()]);
}

#[test]
fn revoke_unknown_fails() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);
    assert_eq!(
        f.client
            .try_revoke(&verifier, &f.hash(1), &Method::OutOfBand),
        Err(Ok(Error::AttestationNotFound))
    );
    assert_eq!(
        f.client
            .try_revoke(&verifier, &f.hash(9), &Method::Sep58Rebuild),
        Err(Ok(Error::AttestationNotFound))
    );
}

#[test]
fn revoke_then_attest_appends_at_end() {
    let f = Fixture::new();
    let v = f.verifiers(3);
    for verifier in &v {
        f.attest(verifier);
    }
    f.client.revoke(&v[0], &f.hash(1), &Method::Sep58Rebuild);
    f.attest(&v[0]);
    assert_eq!(f.shown(), [v[1].clone(), v[2].clone(), v[0].clone()]);
}

#[test]
fn revoke_requires_verifier_auth() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let other = f.verifier("bob");
    f.attest(&verifier);
    let hash = f.hash(1);
    let method = Method::Sep58Rebuild;
    let args: Vec<Val> = (verifier.clone(), hash.clone(), method).into_val(&f.env);

    for signer in [&other, &f.admin] {
        sign_only(&f.env, signer, &f.client.address, "revoke", args.clone());
        assert!(matches!(
            f.client.try_revoke(&verifier, &hash, &method),
            Err(Err(_))
        ));
        assert_eq!(f.shown(), std::slice::from_ref(&verifier));
    }

    sign_only(&f.env, &verifier, &f.client.address, "revoke", args);
    f.client.revoke(&verifier, &hash, &method);
    assert!(f.shown().is_empty());
}

#[test]
fn revoke_after_handle_released_works() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);
    f.identity.release(&f.string("alice"));
    f.client
        .revoke(&verifier, &f.hash(1), &Method::Sep58Rebuild);
    assert!(f.shown().is_empty());
}

#[test]
fn revoke_emits_event() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);
    f.client
        .revoke(&verifier, &f.hash(1), &Method::Sep58Rebuild);
    assert_single_event(
        &f.env,
        vec![
            &f.env,
            Symbol::new(&f.env, "revoked").into_val(&f.env),
            f.hash(1).into_val(&f.env),
            verifier.into_val(&f.env),
        ],
        Method::Sep58Rebuild.into_val(&f.env),
    );
}

// ── suspension ──────────────────────────────────────────────────────────────

#[test]
fn suspend_hides_records_from_get_and_list() {
    let f = Fixture::new();
    let v = f.verifiers(3);
    for verifier in &v {
        f.attest(verifier);
    }

    f.client.suspend_verifier(&v[1]);

    assert_eq!(f.shown(), [v[0].clone(), v[2].clone()]);
    // Pages count index positions, so the page holding v[1] is one short.
    let page = |start: u32| -> std::vec::Vec<Address> {
        let page = f.client.list(&f.hash(1), &start, &2);
        page.iter().map(|r| r.verifier).collect()
    };
    assert_eq!(page(0), [v[0].clone()]);
    assert_eq!(page(2), [v[2].clone()]);

    assert!(f.client.get_verifier(&v[1]).unwrap().suspended);
    assert!(!f.client.get_verifier(&v[0]).unwrap().suspended);
    let flags: std::vec::Vec<bool> = f
        .client
        .list_verifiers(&0, &3)
        .iter()
        .map(|info| info.suspended)
        .collect();
    assert_eq!(flags, [false, true, false]);
}

#[test]
fn unsuspend_restores_them() {
    let f = Fixture::new();
    let v = f.verifiers(3);
    for verifier in &v {
        f.attest(verifier);
    }
    let before = f.client.get(&f.hash(1));

    f.client.suspend_verifier(&v[1]);
    f.client.unsuspend_verifier(&v[1]);

    assert_eq!(f.client.get(&f.hash(1)), before);
    assert_eq!(f.client.list(&f.hash(1), &0, &3), before);
    assert!(!f.client.get_verifier(&v[1]).unwrap().suspended);
    f.attest(&v[1]);
}

#[test]
fn suspended_cannot_attest() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);
    f.client.suspend_verifier(&verifier);
    // Neither an update nor a new method.
    for method in [Method::Sep58Rebuild, Method::OutOfBand] {
        assert_eq!(
            f.client.try_attest(&verifier, &f.att(method)),
            Err(Ok(Error::VerifierSuspended))
        );
    }
}

#[test]
fn suspended_cannot_reregister() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.client.suspend_verifier(&verifier);
    let res = f
        .client
        .try_register_verifier(&verifier, &f.string("alice"));
    assert_eq!(res, Err(Ok(Error::VerifierSuspended)));
    assert!(f.client.get_verifier(&verifier).unwrap().suspended);
}

#[test]
fn suspended_can_revoke() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.attest(&verifier);
    f.client.suspend_verifier(&verifier);

    f.client
        .revoke(&verifier, &f.hash(1), &Method::Sep58Rebuild);

    f.client.unsuspend_verifier(&verifier);
    assert!(f.shown().is_empty());
}

#[test]
fn suspend_requires_admin_auth() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let args: Vec<Val> = (verifier.clone(),).into_val(&f.env);
    let sign = |signer: &Address, name: &str| {
        sign_only(&f.env, signer, &f.client.address, name, args.clone())
    };

    sign(&verifier, "suspend_verifier");
    assert!(matches!(
        f.client.try_suspend_verifier(&verifier),
        Err(Err(_))
    ));
    assert!(!f.client.get_verifier(&verifier).unwrap().suspended);

    sign(&f.admin, "suspend_verifier");
    f.client.suspend_verifier(&verifier);
    assert!(f.client.get_verifier(&verifier).unwrap().suspended);

    // Nor can the verifier lift its own suspension.
    sign(&verifier, "unsuspend_verifier");
    assert!(matches!(
        f.client.try_unsuspend_verifier(&verifier),
        Err(Err(_))
    ));
    assert!(f.client.get_verifier(&verifier).unwrap().suspended);

    sign(&f.admin, "unsuspend_verifier");
    f.client.unsuspend_verifier(&verifier);
    assert!(!f.client.get_verifier(&verifier).unwrap().suspended);
}

#[test]
fn suspend_unregistered_fails() {
    let f = Fixture::new();
    let res = f.client.try_suspend_verifier(&f.holder("alice"));
    assert_eq!(res, Err(Ok(Error::VerifierNotRegistered)));
}

#[test]
fn suspend_twice_fails() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.client.suspend_verifier(&verifier);
    assert_eq!(
        f.client.try_suspend_verifier(&verifier),
        Err(Ok(Error::AlreadySuspended))
    );
}

#[test]
fn unsuspend_not_suspended_fails() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    assert_eq!(
        f.client.try_unsuspend_verifier(&verifier),
        Err(Ok(Error::NotSuspended))
    );
}

#[test]
fn admin_calls_before_initialize_fail() {
    let env = Env::default();
    let client = AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, ()));
    let someone = Address::generate(&env);
    let expected = Err(Ok(Error::NotInitialized));
    assert_eq!(client.try_suspend_verifier(&someone), expected);
    assert_eq!(client.try_unsuspend_verifier(&someone), expected);
    assert_eq!(client.try_set_admin(&someone), expected);
}

#[test]
fn suspended_cap_enforced() {
    let f = Fixture::new();
    let v = f.verifiers(2);
    // Fill all but one place directly: registering 63 more verifiers would only
    // make the snapshot huge.
    f.env.as_contract(&f.client.address, || {
        let mut set = Vec::new(&f.env);
        for _ in 0..MAX_SUSPENDED - 1 {
            set.push_back(Address::generate(&f.env));
        }
        f.env.storage().instance().set(&DataKey::Suspended, &set);
    });

    f.client.suspend_verifier(&v[0]);
    assert_eq!(
        f.client.try_suspend_verifier(&v[1]),
        Err(Ok(Error::TooManySuspended))
    );

    // Unsuspending makes room again.
    f.client.unsuspend_verifier(&v[0]);
    f.client.suspend_verifier(&v[1]);
}

#[test]
fn full_index_evicts_suspended_first() {
    let f = Fixture::new();
    let v = f.verifiers(MAX_VERIFIERS_PER_HASH + 3);
    let full = MAX_VERIFIERS_PER_HASH as usize;
    for verifier in &v[..full] {
        f.attest(verifier);
    }
    // Every one of a suspended verifier's entries goes, not just the first.
    f.client.attest(&v[3], &f.att(Method::OutOfBand));
    f.client.suspend_verifier(&v[3]);
    f.client.suspend_verifier(&v[5]);

    // A verifier already in the index does not trigger eviction.
    f.client.attest(&v[0], &f.att(Method::OutOfBand));
    assert_eq!(f.index().len(), full + 2);

    f.attest(&v[full]);

    let mut expected: std::vec::Vec<Address> = v[..full].to_vec();
    expected.retain(|a| *a != v[3] && *a != v[5]);
    expected.push(v[0].clone());
    expected.push(v[full].clone());
    assert_eq!(f.shown(), expected);
    assert_eq!(f.index().len(), expected.len());

    // Unsuspending does not bring an evicted record back.
    f.client.unsuspend_verifier(&v[3]);
    assert_eq!(f.shown(), expected);
    let get_by = || f.client.get_by(&f.hash(1), &v[3], &Method::Sep58Rebuild);
    assert_eq!(get_by(), None);

    // Attesting again does, at the end, and takes the last free place.
    f.attest(&v[3]);
    expected.push(v[3].clone());
    assert_eq!(f.shown(), expected);
    assert!(get_by().is_some());

    // Nobody in the index is suspended now, so the cap applies.
    assert_eq!(
        f.client
            .try_attest(&v[full + 1], &f.att(Method::Sep58Rebuild)),
        Err(Ok(Error::TooManyVerifiers))
    );
    assert_eq!(f.shown(), expected);
}

#[test]
fn evicted_record_can_still_be_revoked() {
    let f = Fixture::new();
    let v = f.verifiers(MAX_VERIFIERS_PER_HASH + 1);
    let (last, present) = v.split_last().unwrap();
    for verifier in present {
        f.attest(verifier);
    }
    f.client.suspend_verifier(&v[0]);
    f.attest(last);
    let before = f.index();

    f.client.revoke(&v[0], &f.hash(1), &Method::Sep58Rebuild);
    assert_eq!(f.index(), before);
}

#[test]
fn suspend_verifier_emits_event() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.client.suspend_verifier(&verifier);
    assert_single_event(
        &f.env,
        vec![
            &f.env,
            Symbol::new(&f.env, "verifier_suspended").into_val(&f.env),
            verifier.into_val(&f.env),
        ],
        ().into_val(&f.env),
    );
}

#[test]
fn unsuspend_verifier_emits_event() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    f.client.suspend_verifier(&verifier);
    f.client.unsuspend_verifier(&verifier);
    assert_single_event(
        &f.env,
        vec![
            &f.env,
            Symbol::new(&f.env, "verifier_unsuspended").into_val(&f.env),
            verifier.into_val(&f.env),
        ],
        ().into_val(&f.env),
    );
}

// ── events (#1133) ──────────────────────────────────────────────────────────
//
// Readers decode events by position and type. The `*_emits_event` tests and
// `register_verifier_happy_path` pin each event's topics and data; the ones
// here pin what those leave open. They assert everything they are about, so
// they run without snapshots.

/// A unit enum variant as it is on the wire: a one-symbol vector. Spelled out,
/// so that renaming a variant fails here instead of renaming both sides.
fn variant(env: &Env, name: &str) -> Val {
    vec![env, Symbol::new(env, name)].into_val(env)
}

/// The `attested` topics for `hash(1)`.
fn attested_topics(f: &Fixture, verifier: &Address) -> Vec<Val> {
    vec![
        &f.env,
        Symbol::new(&f.env, "attested").into_val(&f.env),
        f.hash(1).into_val(&f.env),
        verifier.into_val(&f.env),
    ]
}

#[test]
fn attested_layout_without_bundle_hash() {
    let f = Fixture::without_snapshots();
    let alice = f.verifier("alice");
    f.attest(&alice);

    let sym = |s: &str| Symbol::new(&f.env, s);
    let data: soroban_sdk::Map<Symbol, Val> = map![
        &f.env,
        (sym("wasm_hash"), f.hash(1).into_val(&f.env)),
        (sym("method"), variant(&f.env, "Sep58Rebuild")),
        (sym("result"), variant(&f.env, "Verified")),
        (
            sym("source_uri"),
            f.string("https://example.com/source.tar.gz")
                .into_val(&f.env)
        ),
        (sym("source_sha256"), f.hash(2).into_val(&f.env)),
        (
            sym("build_image"),
            f.string("docker.io/stellar/stellar-cli@sha256:abc")
                .into_val(&f.env)
        ),
        (sym("reason"), 0u32.into_val(&f.env)),
        // The key is there with a void value, not left out.
        (sym("bundle_hash"), ().into_val(&f.env)),
    ];
    assert_single_event(&f.env, attested_topics(&f, &alice), data.into_val(&f.env));
}

#[test]
fn attested_layout_with_bundle_hash() {
    let f = Fixture::without_snapshots();
    let alice = f.verifier("alice");
    let att = Attestation {
        result: Verdict::Failed,
        source_uri: f.string(""),
        source_sha256: None,
        build_image: f.string(""),
        reason: 7,
        ..f.att(Method::UpgradeCheck)
    };
    f.client.attest(&alice, &att);

    let sym = |s: &str| Symbol::new(&f.env, s);
    let data: soroban_sdk::Map<Symbol, Val> = map![
        &f.env,
        (sym("wasm_hash"), f.hash(1).into_val(&f.env)),
        (sym("method"), variant(&f.env, "UpgradeCheck")),
        (sym("result"), variant(&f.env, "Failed")),
        (sym("source_uri"), f.string("").into_val(&f.env)),
        (sym("source_sha256"), ().into_val(&f.env)),
        (sym("build_image"), f.string("").into_val(&f.env)),
        (sym("reason"), 7u32.into_val(&f.env)),
        (sym("bundle_hash"), f.hash(3).into_val(&f.env)),
    ];
    assert_single_event(&f.env, attested_topics(&f, &alice), data.into_val(&f.env));
}

#[test]
fn revoked_data_is_the_method() {
    let f = Fixture::without_snapshots();
    let alice = f.verifier("alice");
    for (method, name) in [
        (Method::Sep58Rebuild, "Sep58Rebuild"),
        (Method::Sep55Attestation, "Sep55Attestation"),
        (Method::OutOfBand, "OutOfBand"),
        (Method::UpgradeCheck, "UpgradeCheck"),
    ] {
        f.client.attest(&alice, &f.att(method));
        f.client.revoke(&alice, &f.hash(1), &method);
        assert_single_event(
            &f.env,
            vec![
                &f.env,
                Symbol::new(&f.env, "revoked").into_val(&f.env),
                f.hash(1).into_val(&f.env),
                alice.into_val(&f.env),
            ],
            variant(&f.env, name),
        );
    }
}

#[test]
fn every_write_publishes_exactly_one_event() {
    let f = Fixture::without_snapshots();
    let (env, c) = (&f.env, &f.client);
    let published = |kind: &str| {
        let events = last_events(env);
        assert_eq!(events.len(), 1, "{kind}");
        let topics = events.get(0).unwrap().0;
        let expected = Symbol::new(env, kind).into_val(env);
        assert!(val_eq(env, &topics.get(0).unwrap(), &expected), "{kind}");
    };

    published("initialized");
    let alice = f.holder("alice");
    c.register_verifier(&alice, &f.string("alice"));
    published("verifier_registered");
    c.register_verifier(&alice, &f.string("alice"));
    published("verifier_registered");
    f.attest(&alice);
    published("attested");
    // Overwriting a verdict is another `attested`, with no `revoked` before it.
    f.attest(&alice);
    published("attested");
    c.revoke(&alice, &f.hash(1), &Method::Sep58Rebuild);
    published("revoked");
    c.suspend_verifier(&alice);
    published("verifier_suspended");
    c.unsuspend_verifier(&alice);
    published("verifier_unsuspended");
    c.set_admin(&alice);
    published("admin_changed");
}

#[test]
fn reads_publish_no_events() {
    let f = Fixture::without_snapshots();
    let (env, c, hash) = (&f.env, &f.client, f.hash(1));
    let alice = f.verifier("alice");
    let silent = |name: &str| assert!(last_events(env).is_empty(), "{name}");
    f.attest(&alice);
    assert_eq!(last_events(env).len(), 1);

    c.admin();
    silent("admin");
    c.identity_registry();
    silent("identity_registry");
    assert_eq!(c.get(&hash).len(), 1);
    silent("get");
    c.get_by(&hash, &alice, &Method::Sep58Rebuild);
    silent("get_by");
    c.list(&hash, &0, &1);
    silent("list");
    c.get_verifier(&alice);
    silent("get_verifier");
    c.verifier_count();
    silent("verifier_count");
    c.list_verifiers(&0, &1);
    silent("list_verifiers");
}

/// The `eventV0` entries in the wasm's spec are what a spec reader (Signet's
/// docs view and visualiser, `stellar contract info interface`) lists. They
/// must describe the layout the tests above pin.
#[test]
fn contract_spec_declares_every_event() {
    use xdr::ReadXdr;
    use xdr::ScSpecEventDataFormat::{SingleValue, Vec as VecFormat};
    use xdr::ScSpecEventParamLocationV0::{Data, TopicList};
    use xdr::ScSpecTypeDef::{Address, BytesN, String, Udt};
    let bytes32 = || BytesN(xdr::ScSpecTypeBytesN { n: 32 });
    let udt = |name: &str| {
        Udt(xdr::ScSpecTypeUdt {
            name: name.try_into().unwrap(),
        })
    };

    type Param<'a> = (&'a str, xdr::ScSpecEventParamLocationV0, xdr::ScSpecTypeDef);
    let check = |spec_xdr: &[u8],
                 name: &str,
                 topic: &str,
                 format: xdr::ScSpecEventDataFormat,
                 params: &[Param]| {
        let entry = xdr::ScSpecEntry::from_xdr(spec_xdr, xdr::Limits::none()).unwrap();
        let xdr::ScSpecEntry::EventV0(event) = entry else {
            panic!("{name}: expected an eventV0 spec entry");
        };
        assert_eq!(event.name.to_utf8_string().unwrap(), name);
        assert_eq!(event.prefix_topics.len(), 1, "{name}");
        assert_eq!(event.prefix_topics[0].to_utf8_string().unwrap(), topic);
        assert_eq!(event.data_format, format, "{name}");
        let declared: std::vec::Vec<_> = event
            .params
            .iter()
            .map(|p| {
                (
                    p.name.to_utf8_string().unwrap(),
                    p.location,
                    p.type_.clone(),
                )
            })
            .collect();
        let expected: std::vec::Vec<_> = params
            .iter()
            .map(|(name, location, ty)| (std::string::String::from(*name), *location, ty.clone()))
            .collect();
        assert_eq!(declared, expected, "{name}");
    };

    check(
        &Initialized::spec_xdr(),
        "Initialized",
        "initialized",
        VecFormat,
        &[
            ("admin", Data, Address),
            ("identity_registry", Data, Address),
        ],
    );
    check(
        &VerifierRegistered::spec_xdr(),
        "VerifierRegistered",
        "verifier_registered",
        SingleValue,
        &[("verifier", TopicList, Address), ("handle", Data, String)],
    );
    check(
        &Attested::spec_xdr(),
        "Attested",
        "attested",
        SingleValue,
        &[
            ("wasm_hash", TopicList, bytes32()),
            ("verifier", TopicList, Address),
            ("att", Data, udt("Attestation")),
        ],
    );
    check(
        &AttestationRevoked::spec_xdr(),
        "AttestationRevoked",
        "revoked",
        SingleValue,
        &[
            ("wasm_hash", TopicList, bytes32()),
            ("verifier", TopicList, Address),
            ("method", Data, udt("Method")),
        ],
    );
    check(
        &VerifierSuspended::spec_xdr(),
        "VerifierSuspended",
        "verifier_suspended",
        SingleValue,
        &[("verifier", TopicList, Address)],
    );
    check(
        &VerifierUnsuspended::spec_xdr(),
        "VerifierUnsuspended",
        "verifier_unsuspended",
        SingleValue,
        &[("verifier", TopicList, Address)],
    );
    check(
        &AdminChanged::spec_xdr(),
        "AdminChanged",
        "admin_changed",
        VecFormat,
        &[("old_admin", Data, Address), ("new_admin", Data, Address)],
    );
}

// ── set_admin ───────────────────────────────────────────────────────────────

#[test]
fn set_admin_rotates_and_old_admin_loses_power() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let new_admin = Address::generate(&f.env);
    let rotate: Vec<Val> = (new_admin.clone(),).into_val(&f.env);
    let suspend: Vec<Val> = (verifier.clone(),).into_val(&f.env);
    let contract = &f.client.address;

    // The incoming admin cannot appoint itself.
    sign_only(&f.env, &new_admin, contract, "set_admin", rotate.clone());
    assert!(matches!(f.client.try_set_admin(&new_admin), Err(Err(_))));
    assert_eq!(f.client.admin(), f.admin);

    sign_only(&f.env, &f.admin, contract, "set_admin", rotate.clone());
    f.client.set_admin(&new_admin);
    assert_eq!(f.client.admin(), new_admin);

    sign_only(
        &f.env,
        &f.admin,
        contract,
        "suspend_verifier",
        suspend.clone(),
    );
    assert!(matches!(
        f.client.try_suspend_verifier(&verifier),
        Err(Err(_))
    ));
    sign_only(&f.env, &f.admin, contract, "set_admin", rotate);
    assert!(matches!(f.client.try_set_admin(&new_admin), Err(Err(_))));

    sign_only(&f.env, &new_admin, contract, "suspend_verifier", suspend);
    f.client.suspend_verifier(&verifier);
    assert!(f.client.get_verifier(&verifier).unwrap().suspended);
}

#[test]
fn set_admin_emits_event() {
    let f = Fixture::new();
    let new_admin = Address::generate(&f.env);
    f.client.set_admin(&new_admin);
    assert_single_event(
        &f.env,
        vec![
            &f.env,
            Symbol::new(&f.env, "admin_changed").into_val(&f.env),
        ],
        vec![&f.env, f.admin.clone(), new_admin].into_val(&f.env),
    );
}

// ── storage lifetime (#1132) ────────────────────────────────────────────────

/// `max_entry_ttl` on testnet and mainnet, read from both on 2026-12-23.
const NETWORK_MAX_ENTRY_TTL: u32 = 3_110_400;
/// Mainnet's `min_persistent_entry_ttl`, read on the same day.
const MAINNET_MIN_PERSISTENT_TTL: u32 = 2_073_600;
/// Testnet's.
const TESTNET_MIN_PERSISTENT_TTL: u32 = 120_960;

impl Fixture {
    /// Move `ledgers` ahead.
    fn age(&self, ledgers: u32) {
        let now = self.env.ledger().sequence();
        self.env.ledger().set_sequence_number(now + ledgers);
    }

    /// Age entries at full TTL to just below the threshold, where the next
    /// access extends them.
    fn age_below_threshold(&self) {
        self.age(RECORD_TTL - TTL_THRESHOLD + 1);
    }

    fn instance_ttl(&self) -> u32 {
        self.env.as_contract(&self.client.address, || {
            self.env.storage().instance().get_ttl()
        })
    }

    fn ttl(&self, key: DataKey) -> u32 {
        self.env.as_contract(&self.client.address, || {
            self.env.storage().persistent().get_ttl(&key)
        })
    }

    /// The TTL of `verifier`'s `Sep58Rebuild` record for `hash(1)`.
    fn record_ttl(&self, verifier: &Address) -> u32 {
        self.ttl(DataKey::Record(
            self.hash(1),
            verifier.clone(),
            Method::Sep58Rebuild,
        ))
    }

    fn index_ttl(&self) -> u32 {
        self.ttl(DataKey::Index(self.hash(1)))
    }
}

#[test]
fn ttls_fit_the_network_limits() {
    let quarter = 92 * DAY_LEDGERS;
    for ttl in [RECORD_TTL, INDEX_TTL, VERIFIER_TTL, INSTANCE_TTL] {
        assert!(ttl < NETWORK_MAX_ENTRY_TTL);
        assert!(ttl > TTL_THRESHOLD);
    }
    assert!(TTL_THRESHOLD >= quarter);
}

#[test]
fn every_entry_point_keeps_the_instance_alive() {
    // `initialize` is what gives the instance its lifetime in the first place.
    assert_eq!(Fixture::new().instance_ttl(), INSTANCE_TTL);

    // One fresh registry per entry point: `alice` is a verifier with a record,
    // `mallory` a suspended one, and the instance is due an extension.
    let check = |name: &str, call: &dyn Fn(&Fixture, &Address, &Address)| {
        let f = Fixture::new();
        let alice = f.verifier("alice");
        let mallory = f.verifier("mallory");
        f.attest(&alice);
        f.client.suspend_verifier(&mallory);
        f.age_below_threshold();
        assert!(f.instance_ttl() < TTL_THRESHOLD, "fixture for {name}");

        call(&f, &alice, &mallory);
        assert_eq!(f.instance_ttl(), INSTANCE_TTL, "{name}");
    };

    check("admin", &|f, _, _| {
        f.client.admin();
    });
    check("identity_registry", &|f, _, _| {
        f.client.identity_registry();
    });
    check("set_admin", &|f, alice, _| f.client.set_admin(alice));
    check("suspend_verifier", &|f, alice, _| {
        f.client.suspend_verifier(alice)
    });
    check("unsuspend_verifier", &|f, _, mallory| {
        f.client.unsuspend_verifier(mallory)
    });
    check("register_verifier", &|f, alice, _| {
        f.client.register_verifier(alice, &f.string("alice"))
    });
    check("attest", &|f, alice, _| f.attest(alice));
    check("revoke", &|f, alice, _| {
        f.client.revoke(alice, &f.hash(1), &Method::Sep58Rebuild)
    });
    check("get", &|f, _, _| {
        f.client.get(&f.hash(1));
    });
    // Finding nothing is still someone using the registry.
    check("get, unknown hash", &|f, _, _| {
        assert!(f.client.get(&f.hash(9)).is_empty());
    });
    check("get_by", &|f, alice, _| {
        f.client.get_by(&f.hash(1), alice, &Method::Sep58Rebuild);
    });
    check("list", &|f, _, _| {
        f.client.list(&f.hash(1), &0, &1);
    });
    check("get_verifier", &|f, alice, _| {
        f.client.get_verifier(alice);
    });
    check("verifier_count", &|f, _, _| {
        f.client.verifier_count();
    });
    check("list_verifiers", &|f, _, _| {
        f.client.list_verifiers(&0, &1);
    });
}

#[test]
fn attest_aligns_record_and_index_ttl() {
    let f = Fixture::new();
    let alice = f.verifier("alice");
    let bob = f.verifier("bob");
    let ttls = |verifier: &Address| {
        [
            f.record_ttl(verifier),
            f.index_ttl(),
            f.ttl(DataKey::Verifier(verifier.clone())),
        ]
    };

    // The registration is older than the record and still above the threshold,
    // so only an unconditional extension brings the two level.
    f.age(1_000);
    f.attest(&alice);
    assert_eq!(ttls(&alice), [RECORD_TTL; 3]);

    // A second verifier renews the shared index, not the first one's record.
    f.age(1_000);
    f.attest(&bob);
    assert_eq!(ttls(&bob), [RECORD_TTL; 3]);
    assert_eq!(f.record_ttl(&alice), RECORD_TTL - 1_000);

    // Attesting again levels an old record with everything else.
    f.attest(&alice);
    assert_eq!(ttls(&alice), [RECORD_TTL; 3]);
}

#[test]
fn register_verifier_extends_its_entries() {
    let f = Fixture::new();
    f.verifier("alice");
    let bob = f.verifier("bob");
    let ttls = || {
        [
            f.ttl(DataKey::Verifier(bob.clone())),
            f.ttl(DataKey::VerifierSlot(bob.clone())),
            f.ttl(DataKey::VerifierAt(1)),
        ]
    };
    assert_eq!(ttls(), [VERIFIER_TTL; 3]);

    f.age(1_000);
    f.client.register_verifier(&bob, &f.string("bob"));
    assert_eq!(ttls(), [VERIFIER_TTL; 3]);
    // Only its own slot.
    assert_eq!(f.ttl(DataKey::VerifierAt(0)), VERIFIER_TTL - 1_000);
}

#[test]
fn get_extends_returned_records() {
    let check = |name: &str, read: &dyn Fn(&Fixture, &Address)| {
        let f = Fixture::new();
        let alice = f.verifier("alice");
        let mallory = f.verifier("mallory");
        f.attest(&alice);
        f.attest(&mallory);
        f.client.suspend_verifier(&mallory);

        // Above the threshold a read costs no rent.
        f.age(RECORD_TTL - TTL_THRESHOLD - 1);
        read(&f, &alice);
        assert_eq!(f.record_ttl(&alice), TTL_THRESHOLD + 1, "{name}");
        assert_eq!(f.index_ttl(), TTL_THRESHOLD + 1, "{name}");

        // Below it, the index and what was returned are extended.
        f.age(2);
        read(&f, &alice);
        assert_eq!(f.record_ttl(&alice), RECORD_TTL, "{name}");
        assert_eq!(f.index_ttl(), INDEX_TTL, "{name}");
        // A suspended verifier's record is not returned, so it keeps ageing.
        assert_eq!(f.record_ttl(&mallory), TTL_THRESHOLD - 1, "{name}");
    };

    check("get", &|f, _| {
        assert_eq!(f.client.get(&f.hash(1)).len(), 1);
    });
    check("get_by", &|f, alice| {
        let method = Method::Sep58Rebuild;
        assert!(f.client.get_by(&f.hash(1), alice, &method).is_some());
    });
    check("list", &|f, _| {
        assert_eq!(f.client.list(&f.hash(1), &0, &1).len(), 1);
    });
}

/// The index is live, one record behind it has archived.
///
/// Since SDK 23 the test host does what the network does since protocol 23
/// (CAP-66): it restores the archived record and the read succeeds. It is not
/// an error, and above all not a shorter list that looks complete. Before
/// protocol 23 the same read failed.
#[test]
fn untouched_record_archives_after_ttl() {
    // A restored entry starts at the network's minimum. Testnet's is below the
    // threshold, so `get` extends the record on top; mainnet's is above it.
    for (network_minimum, ttl_after_get) in [
        (TESTNET_MIN_PERSISTENT_TTL, RECORD_TTL),
        (MAINNET_MIN_PERSISTENT_TTL, MAINNET_MIN_PERSISTENT_TTL - 1),
    ] {
        let f = Fixture::new();
        f.env.ledger().set_min_persistent_entry_ttl(network_minimum);
        let alice = f.verifier("alice");
        let bob = f.verifier("bob");
        f.attest(&alice);
        let signed = f.client.get(&f.hash(1)).get(0);

        // Bob attests late enough to renew the instance as well as the index,
        // and leaves Alice's record alone.
        let bob_attests_after = RECORD_TTL - TTL_THRESHOLD + 1;
        f.age(bob_attests_after);
        f.attest(&bob);

        // Alice's record is live through its last ledger...
        f.age(RECORD_TTL - bob_attests_after);
        assert_eq!(f.record_ttl(&alice), 0);
        // ...and archived one later, while all else that `get` reads is not.
        f.age(1);
        let left = bob_attests_after - 1;
        assert_eq!(f.instance_ttl(), left);
        assert_eq!(f.index_ttl(), left);
        assert_eq!(f.record_ttl(&bob), left);

        let records = f.client.get(&f.hash(1));
        // The restore is the one write of a call that otherwise only reads.
        assert_eq!(f.env.cost_estimate().resources().write_entries, 1);
        assert_eq!(records.len(), 2);
        assert_eq!(records.get(0), signed);
        assert_eq!(records.get(1).unwrap().verifier, bob);
        assert_eq!(f.record_ttl(&alice), ttl_after_get);

        // Live again, so the next read restores nothing.
        f.client.get(&f.hash(1));
        assert_eq!(f.env.cost_estimate().resources().write_entries, 0);
    }
}

// ── auth matrix ─────────────────────────────────────────────────────────────
//
// One test per write, matching the README's "Auth matrix". `mock_all_auths`
// accepts any signer, so it cannot catch a write that checks the wrong address;
// here exactly one address signs each call.

type Outcome =
    Result<Result<(), soroban_sdk::ConversionError>, Result<Error, soroban_sdk::InvokeError>>;

/// Everything the contract has in instance and persistent storage.
fn stored(env: &Env, contract: &Address) -> (xdr::ScVal, xdr::ScVal) {
    env.as_contract(contract, || {
        let instance = env.storage().instance().all();
        let persistent = env.storage().persistent().all();
        (
            xdr::ScVal::try_from_val(env, &instance.to_val()).unwrap(),
            xdr::ScVal::try_from_val(env, &persistent.to_val()).unwrap(),
        )
    })
}

/// `call`, which invokes `fn_name` with `args`, needs the signature of `signer`.
///
/// Signed by nobody, or by any of `refused`, it fails and changes no storage.
/// The same call then succeeds once `signer` signs it, so the signature was all
/// that was wrong. That signature is also the only one the call uses: another
/// signer, or a sub-invocation such as `resolve` on the identity registry,
/// would show in `env.auths()`.
fn assert_signed_by(
    env: &Env,
    contract: &Address,
    (fn_name, args): (&str, Vec<Val>),
    signer: &Address,
    refused: &[&Address],
    call: impl Fn() -> Outcome,
) {
    let before = stored(env, contract);
    env.set_auths(&[]);
    assert!(
        matches!(call(), Err(Err(_))),
        "{fn_name} passed with no signature"
    );
    assert_eq!(stored(env, contract), before);

    for (i, wrong) in refused.iter().enumerate() {
        sign_only(env, wrong, contract, fn_name, args.clone());
        assert!(
            matches!(call(), Err(Err(_))),
            "{fn_name} passed when signed by refused[{i}]"
        );
        assert_eq!(stored(env, contract), before);
    }

    sign_only(env, signer, contract, fn_name, args.clone());
    assert_eq!(call(), Ok(Ok(())), "{fn_name} failed for its signer");
    assert_eq!(
        env.auths(),
        std::vec![(
            signer.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    contract.clone(),
                    Symbol::new(env, fn_name),
                    args,
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
    assert_ne!(stored(env, contract), before);
}

#[test]
fn auth_initialize_admin_only() {
    let env = Env::default();
    let client = AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, ()));
    let admin = Address::generate(&env);
    let identity = Address::generate(&env);
    assert_signed_by(
        &env,
        &client.address,
        (
            "initialize",
            (admin.clone(), identity.clone()).into_val(&env),
        ),
        &admin,
        &[&Address::generate(&env), &identity],
        || client.try_initialize(&admin, &identity),
    );
}

#[test]
fn auth_register_verifier_verifier_only() {
    let f = Fixture::new();
    let handle = f.string("alice");
    let previous_owner = f.holder("alice");
    let verifier = Address::generate(&f.env);
    f.identity.transfer_handle(&handle, &verifier);
    assert_signed_by(
        &f.env,
        &f.client.address,
        (
            "register_verifier",
            (verifier.clone(), handle.clone()).into_val(&f.env),
        ),
        &verifier,
        &[&previous_owner, &f.admin],
        || f.client.try_register_verifier(&verifier, &handle),
    );
}

#[test]
fn auth_attest_verifier_only() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let other = f.verifier("bob");
    let att = f.att(Method::Sep58Rebuild);
    assert_signed_by(
        &f.env,
        &f.client.address,
        ("attest", (verifier.clone(), att.clone()).into_val(&f.env)),
        &verifier,
        &[&other, &f.admin],
        || f.client.try_attest(&verifier, &att),
    );
}

/// The signature covers the whole attestation: signed for one, it does not
/// carry another that differs in any single part.
#[test]
fn auth_attest_signature_is_bound_to_the_attestation() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let signed = f.att(Method::Sep58Rebuild);
    let args: Vec<Val> = (verifier.clone(), signed.clone()).into_val(&f.env);
    let submit = |att: &Attestation| {
        sign_only(&f.env, &verifier, &f.client.address, "attest", args.clone());
        f.client.try_attest(&verifier, att)
    };

    // Each is valid on its own, so only the signature can refuse it.
    let changed = [
        Attestation {
            wasm_hash: f.hash(9),
            ..signed.clone()
        },
        Attestation {
            method: Method::OutOfBand,
            ..signed.clone()
        },
        Attestation {
            result: Verdict::Mismatch,
            reason: 205,
            ..signed.clone()
        },
        Attestation {
            source_uri: f.string("https://example.com/other.tar.gz"),
            ..signed.clone()
        },
        Attestation {
            source_sha256: None,
            ..signed.clone()
        },
        Attestation {
            build_image: f.string("other"),
            ..signed.clone()
        },
        Attestation {
            bundle_hash: Some(f.hash(9)),
            ..signed.clone()
        },
    ];
    let before = stored(&f.env, &f.client.address);
    for att in &changed {
        assert_eq!(validate_attestation(att), Ok(()));
        assert!(matches!(submit(att), Err(Err(_))), "accepted {att:?}");
        assert_eq!(stored(&f.env, &f.client.address), before);
    }

    assert_eq!(submit(&signed), Ok(Ok(())));
}

#[test]
fn auth_revoke_verifier_only() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let other = f.verifier("bob");
    f.attest(&verifier);
    f.attest(&other);
    let hash = f.hash(1);
    let method = Method::Sep58Rebuild;
    assert_signed_by(
        &f.env,
        &f.client.address,
        (
            "revoke",
            (verifier.clone(), hash.clone(), method).into_val(&f.env),
        ),
        &verifier,
        &[&other, &f.admin],
        || f.client.try_revoke(&verifier, &hash, &method),
    );
    assert_eq!(f.shown(), [other]);
}

#[test]
fn auth_suspend_and_unsuspend_admin_only() {
    let f = Fixture::new();
    let verifier = f.verifier("alice");
    let other = f.verifier("bob");
    let args: Vec<Val> = (verifier.clone(),).into_val(&f.env);
    assert_signed_by(
        &f.env,
        &f.client.address,
        ("suspend_verifier", args.clone()),
        &f.admin,
        &[&verifier, &other],
        || f.client.try_suspend_verifier(&verifier),
    );
    assert_signed_by(
        &f.env,
        &f.client.address,
        ("unsuspend_verifier", args),
        &f.admin,
        &[&verifier, &other],
        || f.client.try_unsuspend_verifier(&verifier),
    );
}

#[test]
fn auth_set_admin_current_admin_only() {
    let f = Fixture::new();
    let new_admin = Address::generate(&f.env);
    let verifier = f.verifier("alice");
    assert_signed_by(
        &f.env,
        &f.client.address,
        ("set_admin", (new_admin.clone(),).into_val(&f.env)),
        &f.admin,
        &[&new_admin, &verifier],
        || f.client.try_set_admin(&new_admin),
    );
}
