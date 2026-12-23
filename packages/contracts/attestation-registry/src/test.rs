#![cfg(test)]

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events, MockAuth, MockAuthInvoke},
    xdr, Address, Env, IntoVal, Symbol, TryFromVal, Val, Vec,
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

fn setup() -> (Env, AttestationRegistryClient<'static>, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(AttestationRegistry, ());
    let client = AttestationRegistryClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let identity_registry = Address::generate(&env);
    client.initialize(&admin, &identity_registry);
    (env, client, admin, identity_registry)
}

#[test]
fn initialize_stores_admin_and_identity_registry() {
    let (_env, client, admin, identity_registry) = setup();
    assert_eq!(client.admin(), admin);
    assert_eq!(client.identity_registry(), identity_registry);
}

#[test]
fn initialize_twice_fails() {
    let (env, client, admin, identity_registry) = setup();
    let err = client.try_initialize(&admin, &identity_registry);
    assert_eq!(err, Err(Ok(Error::AlreadyInitialized)));
    let other = Address::generate(&env);
    assert_eq!(
        client.try_initialize(&other, &identity_registry),
        Err(Ok(Error::AlreadyInitialized))
    );
}

#[test]
#[should_panic]
fn initialize_requires_admin_auth() {
    let env = Env::default();
    let contract_id = env.register(AttestationRegistry, ());
    let client = AttestationRegistryClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let other = Address::generate(&env);
    let identity_registry = Address::generate(&env);

    env.mock_auths(&[MockAuth {
        address: &other,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "initialize",
            args: (&admin, &identity_registry).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    client.initialize(&admin, &identity_registry);
}

#[test]
fn initialize_emits_event() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(AttestationRegistry, ());
    let client = AttestationRegistryClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let identity_registry = Address::generate(&env);

    client.initialize(&admin, &identity_registry);

    let mut topics = Vec::new(&env);
    topics.push_back(Symbol::new(&env, "initialized").into_val(&env));
    let mut data: Vec<Val> = Vec::new(&env);
    data.push_back(admin.into_val(&env));
    data.push_back(identity_registry.into_val(&env));
    assert_single_event(&env, topics, data.into_val(&env));
}

#[test]
fn getters_before_initialize_fail() {
    let env = Env::default();
    let contract_id = env.register(AttestationRegistry, ());
    let client = AttestationRegistryClient::new(&env, &contract_id);

    assert_eq!(client.try_admin(), Err(Ok(Error::NotInitialized)));
    assert_eq!(
        client.try_identity_registry(),
        Err(Ok(Error::NotInitialized))
    );
}
