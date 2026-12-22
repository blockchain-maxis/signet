#![cfg(test)]

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events, MockAuth, MockAuthInvoke},
    vec, xdr, Address, Env, IntoVal, Symbol, TryFromVal, Val, Vec,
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
