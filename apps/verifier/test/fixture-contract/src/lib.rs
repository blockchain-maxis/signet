#![no_std]

use soroban_sdk::{contract, contractimpl, symbol_short, Env, Symbol};

#[contract]
pub struct Fixture;

#[contractimpl]
impl Fixture {
    pub fn hello(_env: Env) -> Symbol {
        symbol_short!("hello")
    }
}
