#![cfg(test)]

extern crate std;

use super::*;
use identity_registry::{IdentityRegistry, IdentityRegistryClient};
use soroban_sdk::{
    testutils::{Address as _, Events, MockAuth, MockAuthInvoke},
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
