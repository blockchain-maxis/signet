use super::*;
use soroban_sdk::testutils::Address as _;

#[contract]
struct FakeIdentity;

#[contractimpl]
impl FakeIdentity {
    pub fn __constructor(env: Env, owner: Address) {
        env.storage().instance().set(&0u32, &owner);
    }
    pub fn resolve(env: Env, handle: String) -> Option<Address> {
        (handle == String::from_str(&env, "ada"))
            .then(|| env.storage().instance().get(&0u32).unwrap())
    }
}

#[test]
fn registers_only_the_owner_of_the_handle() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let identity = env.register(FakeIdentity, (owner.clone(),));
    let client =
        AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, (identity,)));
    let ada = String::from_str(&env, "ada");

    client.register_verifier(&owner, &ada);
    assert_eq!(env.auths().len(), 1);
    assert_eq!(
        client.try_register_verifier(&Address::generate(&env), &ada),
        Err(Ok(Error::HandleNotBound))
    );
    let long = String::from_str(&env, "abcdefghijklmnopqrstuvwxyz0123456");
    assert_eq!(
        client.try_register_verifier(&owner, &long),
        Err(Ok(Error::HandleTooLong))
    );
}

#[test]
#[should_panic]
fn needs_the_verifiers_signature() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let identity = env.register(FakeIdentity, (owner.clone(),));
    let client =
        AttestationRegistryClient::new(&env, &env.register(AttestationRegistry, (identity,)));
    client.register_verifier(&owner, &String::from_str(&env, "ada"));
}
