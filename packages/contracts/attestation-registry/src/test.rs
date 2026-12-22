#![cfg(test)]

extern crate std;

use super::*;
use identity_registry::{IdentityRegistry, IdentityRegistryClient};
use soroban_sdk::{
    map,
    testutils::{Address as _, Events, Ledger, MockAuth, MockAuthInvoke},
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
}

impl Fixture {
    fn new() -> Self {
        let env = Env::default();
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
