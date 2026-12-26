// One host lane, shared source. Each lane module (`p28`, `p29`) aliases its
// own pinned `soroban_env_host` and `soroban_simulation`, defines
// LEDGER_PROTOCOL, ENV_HOST_VERSION and SIMULATION_VERSION, declares the
// `spec` module, and `include!`s this file, so every lane runs the same code
// against its own host. Every versioned type stays inside the lane; callers
// hand it XDR bytes and get XDR bytes back.

use std::io::Cursor;
use std::rc::Rc;
use std::str::FromStr;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use soroban_env_host::e2e_invoke::{RecordingInvocationAuthMode, RecordingInvocationAuthParams};
use soroban_env_host::storage::{EntryWithLiveUntil, SnapshotSource};
use soroban_env_host::xdr::{
    AccountId, ConfigSettingId, ContractCodeEntry, ContractCodeEntryExt, ContractDataDurability,
    ContractDataEntry, ContractEvent, ContractEventBody, ContractExecutable, ContractId, DiagnosticEvent,
    ExtensionPoint, FeeBumpTransactionInnerTx, Hash, HostFunction, InvokeContractArgs, LedgerEntry,
    LedgerEntryData, LedgerEntryExt, LedgerKey, LedgerKeyAccount, LedgerKeyConfigSetting,
    LedgerKeyContractCode, LedgerKeyContractData, Limited, Limits, MuxedAccount, OperationBody,
    ReadXdr, ScAddress, ScContractInstance, ScEnvMetaEntry, ScError, ScErrorCode, ScErrorType, ScMap, ScMapEntry,
    ScSpecEntry, ScSymbol, ScVal, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
    SorobanCredentials, SorobanTransactionData, StringM, TransactionEnvelope, TransactionExt,
    TransactionMeta,
    WriteXdr,
};
use soroban_env_host::{HostError, LedgerInfo};
use soroban_simulation::simulation::{
    simulate_invoke_host_function_op, SimulationAdjustmentConfig,
};
use soroban_simulation::NetworkConfig;

use super::{
    AuthMode, BudgetOverride, ByteSnapshotSource, DiffRules, DiffSide, DiffWrite, LayoutReplay, EffectiveBudget, BUDGET_CEILING_FACTOR, DecodeTarget, DerivedKey, EntryChangeBytes, ErrorCase, ExternalRef,
    Installed, InstanceInfo, InterfaceVersion, InvocationFailure, KeyRequest, Lane, LaneError,
    SimulateBytes, SimulateResultBytes, SnapshotBytes, SnapshotEntryBytes, StorageOverride, StorageWrite, Durability, SwapResultBytes, TraceCall, TransactionResources, WasmInspection,
};


/// Custom WASM section that holds the contract spec.
const SPEC_SECTION: &str = "contractspecv0";

pub struct HostLane;

pub static LANE: HostLane = HostLane;

fn invalid(what: &'static str) -> LaneError {
    LaneError::InvalidXdr {
        what,
        protocol: LEDGER_PROTOCOL,
    }
}

/// The limits every XDR value this lane decodes is read under (#525). XDR
/// comes from RPC nodes and from bundles other people wrote, so an unbounded
/// read is a crash waiting: depth caps nesting (an `ScVal` vector inside a
/// vector, ten thousand deep, would otherwise overflow the stack), and length
/// caps the bytes read, at the largest line the protocol carries
/// (`framing::MAX_LINE_BYTES`). The depth is the host's own default.
pub(crate) const DECODE_LIMITS: Limits = Limits {
    depth: 500,
    len: 64 * 1024 * 1024,
};

/// The one place this lane turns bytes into an XDR value. Everything decodes
/// here, or through [`xdr_reader`] for values packed back to back; a test
/// (`tests/xdr_decode_sites.rs`) holds every other file to that.
fn decode_xdr<T: ReadXdr>(bytes: &[u8]) -> Result<T, soroban_env_host::xdr::Error> {
    T::from_xdr(bytes, DECODE_LIMITS)
}

/// A reader over XDR values written back to back (a WASM custom section),
/// under [`DECODE_LIMITS`].
fn xdr_reader(bytes: &[u8]) -> Limited<Cursor<&[u8]>> {
    Limited::new(Cursor::new(bytes), DECODE_LIMITS)
}

fn decode<T: ReadXdr>(bytes: &[u8], what: &'static str) -> Result<T, LaneError> {
    decode_xdr(bytes).map_err(|_| invalid(what))
}

fn encode<T: WriteXdr>(value: &T, what: &'static str) -> Result<Vec<u8>, LaneError> {
    value.to_xdr(Limits::none()).map_err(|_| invalid(what))
}

fn input_error() -> HostError {
    HostError::from(soroban_env_host::Error::from_type_and_code(
        ScErrorType::Value,
        ScErrorCode::InvalidInput,
    ))
}

/// The host's view of a [`ByteSnapshotSource`]: keys are encoded and entries
/// decoded with this lane's XDR crate on the way through.
struct BytesSnapshot(Rc<dyn ByteSnapshotSource>);

impl SnapshotSource for BytesSnapshot {
    fn get(&self, key: &Rc<LedgerKey>) -> Result<Option<EntryWithLiveUntil>, HostError> {
        let key_xdr = key.to_xdr(Limits::none()).map_err(|_| input_error())?;
        // A source that gave up keeps its reason; the host just has to stop.
        let found = self.0.get(&key_xdr).map_err(|_| {
            HostError::from(soroban_env_host::Error::from_type_and_code(
                ScErrorType::Storage,
                ScErrorCode::MissingValue,
            ))
        })?;
        let Some((entry_xdr, live_until)) = found else {
            return Ok(None);
        };
        let entry = decode_xdr::<LedgerEntry>(&entry_xdr).map_err(|_| input_error())?;
        Ok(Some((Rc::new(entry), live_until)))
    }
}

/// The host imports that change a contract's own code on-chain, as
/// soroban-env-common's `env.json` exports them for this lane: module `l`,
/// `6` (`update_current_contract_wasm`) and, from protocol 28, `j`
/// (`update_current_contract_executable_ref`).
const UPDATE_WASM_IMPORT: (&str, &str) = ("l", "6");
const UPDATE_EXECUTABLE_REF_IMPORT: (&str, &str) = ("l", "j");

/// Whether an executable can replace its own code on-chain (#540): it must
/// import one of the update functions. A contract upgraded from outside (a
/// proxy or factory pattern) does not show here.
fn upgradeability(imports: &[(String, String)]) -> &'static str {
    let has = |(module, name): (&str, &str)| imports.iter().any(|(m, n)| m == module && n == name);
    if has(UPDATE_WASM_IMPORT) {
        "wasm"
    } else if has(UPDATE_EXECUTABLE_REF_IMPORT) {
        "executable-ref"
    } else {
        "none"
    }
}

/// Applies a budget override to the network's limits, refusing one past
/// [`BUDGET_CEILING_FACTOR`] times them (#536).
fn apply_budget(
    config: &mut NetworkConfig,
    requested: Option<BudgetOverride>,
) -> Result<EffectiveBudget, LaneError> {
    let network_instructions = u64::try_from(config.tx_max_instructions).unwrap_or(0);
    let network_mem = u64::from(config.tx_memory_limit);
    let Some(requested) = requested else {
        return Ok(EffectiveBudget {
            instructions: network_instructions,
            mem_bytes: network_mem,
            overridden: false,
        });
    };
    let check = |what: &'static str, value: u64, network: u64| {
        let ceiling = network.saturating_mul(BUDGET_CEILING_FACTOR);
        if value == 0 || value > ceiling {
            return Err(LaneError::InvalidInput {
                what,
                detail: format!(
                    "{value} is outside 1..={ceiling} ({BUDGET_CEILING_FACTOR}x the network's {network})"
                ),
            });
        }
        Ok(value)
    };
    let instructions = match requested.instructions {
        Some(v) => check("budget.instructions", v, network_instructions)?,
        None if requested.unlimited => network_instructions.saturating_mul(BUDGET_CEILING_FACTOR),
        None => network_instructions,
    };
    let mem_bytes = match requested.mem_bytes {
        Some(v) => check("budget.mem_bytes", v, network_mem)?,
        None if requested.unlimited => network_mem.saturating_mul(BUDGET_CEILING_FACTOR),
        None => network_mem,
    };
    config.tx_max_instructions = i64::try_from(instructions).unwrap_or(i64::MAX);
    config.tx_memory_limit = u32::try_from(mem_bytes).unwrap_or(u32::MAX);
    Ok(EffectiveBudget {
        instructions,
        mem_bytes,
        overridden: true,
    })
}

/// How an invocation failed, in the host's terms.
fn invocation_failure(error: &HostError) -> InvocationFailure {
    let detail = format!("{:?}", error.error);
    match ScError::try_from(error.error) {
        Ok(sc) => {
            let (error_type, error_code) = spec::host_error_parts(&sc);
            InvocationFailure {
                contract_code: match sc {
                    ScError::Contract(code) => Some(code),
                    _ => None,
                },
                error_type,
                error_code,
                detail,
            }
        }
        Err(_) => InvocationFailure {
            contract_code: None,
            error_type: "Unknown".into(),
            error_code: "Unknown".into(),
            detail,
        },
    }
}

/// Read one unsigned LEB128 `u32` from `bytes` at `*at`.
fn read_leb_u32(bytes: &[u8], at: &mut usize) -> Result<u32, LaneError> {
    let mut value: u32 = 0;
    for shift in (0..35).step_by(7) {
        let byte = *bytes
            .get(*at)
            .ok_or_else(|| LaneError::InvalidWasm("truncated section header".into()))?;
        *at += 1;
        value |= u32::from(byte & 0x7f)
            .checked_shl(shift)
            .ok_or_else(|| LaneError::InvalidWasm("oversized LEB128".into()))?;
        if byte & 0x80 == 0 {
            return Ok(value);
        }
    }
    Err(LaneError::InvalidWasm("oversized LEB128".into()))
}

/// The payloads of every custom section called `name`, in file order.
fn custom_sections<'a>(wasm: &'a [u8], name: &str) -> Result<Vec<&'a [u8]>, LaneError> {
    let mut found = Vec::new();
    for (id, payload) in wasm_sections(wasm)? {
        if id != SECTION_CUSTOM {
            continue;
        }
        let mut at = 0;
        if read_name(payload, &mut at)? == name {
            found.push(&payload[at..]);
        }
    }
    Ok(found)
}

impl Lane for HostLane {
    fn ledger_protocol(&self) -> u32 {
        LEDGER_PROTOCOL
    }

    fn env_host_version(&self) -> &'static str {
        ENV_HOST_VERSION
    }

    fn simulation_version(&self) -> &'static str {
        SIMULATION_VERSION
    }

    fn check_ledger_key(&self, key_xdr: &[u8]) -> Result<(), LaneError> {
        decode::<LedgerKey>(key_xdr, "LedgerKey").map(|_| ())
    }

    fn check_ledger_entry(&self, entry_xdr: &[u8]) -> Result<(), LaneError> {
        decode::<LedgerEntry>(entry_xdr, "LedgerEntry").map(|_| ())
    }

    fn entry_key(&self, entry_xdr: &[u8]) -> Result<Vec<u8>, LaneError> {
        let entry: LedgerEntry = decode(entry_xdr, "LedgerEntry")?;
        encode(&entry.to_key(), "LedgerKey")
    }

    fn contract_max_size_bytes(&self, entry_xdr: &[u8]) -> Result<u32, LaneError> {
        use soroban_env_host::xdr::ConfigSettingEntry;
        let entry: LedgerEntry = decode(entry_xdr, "LedgerEntry")?;
        match entry.data {
            LedgerEntryData::ConfigSetting(ConfigSettingEntry::ContractMaxSizeBytes(limit)) => {
                Ok(limit)
            }
            _ => Err(LaneError::InvalidXdr {
                what: "ContractMaxSizeBytes ConfigSetting entry",
                protocol: LEDGER_PROTOCOL,
            }),
        }
    }

    fn network_config(&self, src: Rc<dyn ByteSnapshotSource>) -> Result<Value, LaneError> {
        let snapshot = BytesSnapshot(src);
        let config = NetworkConfig::load_from_snapshot(&snapshot)
            .map_err(|e| LaneError::NetworkConfig(e.to_string()))?;
        let fees = &config.fee_configuration;
        let rent = &config.rent_fee_configuration;
        Ok(json!({
            "tx_max_instructions": config.tx_max_instructions,
            "tx_memory_limit": config.tx_memory_limit,
            "min_temporary_ttl": config.min_temp_entry_ttl,
            "min_persistent_ttl": config.min_persistent_entry_ttl,
            "max_entry_ttl": config.max_entry_ttl,
            "fee_per_instruction_increment": fees.fee_per_instruction_increment,
            "fee_per_disk_read_entry": fees.fee_per_disk_read_entry,
            "fee_per_write_entry": fees.fee_per_write_entry,
            "fee_per_disk_read_1kb": fees.fee_per_disk_read_1kb,
            "fee_per_write_1kb": fees.fee_per_write_1kb,
            "fee_per_historical_1kb": fees.fee_per_historical_1kb,
            "fee_per_contract_event_1kb": fees.fee_per_contract_event_1kb,
            "fee_per_transaction_size_1kb": fees.fee_per_transaction_size_1kb,
            "fee_per_rent_1kb": rent.fee_per_rent_1kb,
            "persistent_rent_rate_denominator": rent.persistent_rent_rate_denominator,
            "temporary_rent_rate_denominator": rent.temporary_rent_rate_denominator,
        }))
    }

    fn simulate(
        &self,
        request: &SimulateBytes,
        src: Rc<dyn ByteSnapshotSource>,
    ) -> Result<SimulateResultBytes, LaneError> {
        let host_fn: HostFunction = decode(&request.host_function_xdr, "HostFunction")?;
        let source_account: AccountId = decode(&request.source_account_xdr, "AccountId")?;

        let snapshot = Rc::new(BytesSnapshot(src.clone()));
        let mut network_config = NetworkConfig::load_from_snapshot(&*snapshot)
            .map_err(|e| LaneError::NetworkConfig(e.to_string()))?;
        let budget = apply_budget(&mut network_config, request.budget)?;
        let auth_mode = match &request.auth {
            AuthMode::Record => RecordingInvocationAuthMode::Recording(
                RecordingInvocationAuthParams::new(false, false),
            ),
            AuthMode::Strict => {
                RecordingInvocationAuthMode::Recording(RecordingInvocationAuthParams::new(true, false))
            }
            AuthMode::Enforce(entries) => RecordingInvocationAuthMode::Enforcing(
                entries
                    .iter()
                    .map(|e| decode(e, "SorobanAuthorizationEntry"))
                    .collect::<Result<_, _>>()?,
            ),
        };
        let mut ledger_info = LedgerInfo {
            protocol_version: LEDGER_PROTOCOL,
            sequence_number: request.sequence,
            timestamp: request.timestamp,
            network_id: Sha256::digest(request.network_passphrase.as_bytes()).into(),
            base_reserve: request.base_reserve,
            ..LedgerInfo::default()
        };
        network_config.fill_config_fields_in_ledger_info(&mut ledger_info);

        let result = simulate_invoke_host_function_op(
            snapshot,
            &network_config,
            &if request.rpc_adjustment {
                SimulationAdjustmentConfig::default_adjustment()
            } else {
                SimulationAdjustmentConfig::no_adjustments()
            },
            &ledger_info,
            host_fn,
            auth_mode,
            &source_account,
            request.prng_seed,
            request.enable_diagnostics,
        )
        .map_err(|e| LaneError::Simulation(e.to_string()))?;

        let return_value = match &result.invoke_result {
            Ok(value) => Ok(encode(value, "ScVal")?),
            Err(error) => Err(invocation_failure(error)),
        };
        let mut modified_entries = Vec::with_capacity(result.modified_entries.len());
        for diff in &result.modified_entries {
            let Some(entry) = diff.state_after.as_ref().or(diff.state_before.as_ref()) else {
                continue;
            };
            let key = entry.to_key();
            let key_xdr = encode(&key, "LedgerKey")?;
            // The diff carries no TTL: an entry that existed keeps its own,
            // a new one gets the network's minimum for its durability.
            let previous_ttl = src
                .get(&key_xdr)
                .ok()
                .flatten()
                .and_then(|(_, live_until)| live_until);
            let live_until = match (&diff.state_before, previous_ttl) {
                // An archived entry the call restored starts a fresh TTL,
                // as a restored entry does on the network.
                (Some(_), Some(ttl)) if ttl >= request.sequence => Some(ttl),
                _ => match &key {
                    LedgerKey::ContractData(data)
                        if data.durability == ContractDataDurability::Temporary =>
                    {
                        Some(
                            request
                                .sequence
                                .saturating_add(ledger_info.min_temp_entry_ttl - 1),
                        )
                    }
                    LedgerKey::ContractData(_) | LedgerKey::ContractCode(_) => Some(
                        request
                            .sequence
                            .saturating_add(ledger_info.min_persistent_entry_ttl - 1),
                    ),
                    _ => None,
                },
            };
            modified_entries.push(EntryChangeBytes {
                key_xdr,
                before_xdr: diff
                    .state_before
                    .as_ref()
                    .map(|before| encode(before, "LedgerEntry"))
                    .transpose()?,
                entry_xdr: diff
                    .state_after
                    .as_ref()
                    .map(|after| encode(after, "LedgerEntry"))
                    .transpose()?,
                live_until,
            });
        }

        Ok(SimulateResultBytes {
            return_value,
            contract_events_xdr: result
                .contract_events
                .iter()
                .map(|e| encode(e, "ContractEvent"))
                .collect::<Result<_, _>>()?,
            diagnostic_events_xdr: result
                .diagnostic_events
                .iter()
                .map(|e| encode(e, "DiagnosticEvent"))
                .collect::<Result<_, _>>()?,
            auth_xdr: result
                .auth
                .iter()
                .map(|a| encode(a, "SorobanAuthorizationEntry"))
                .collect::<Result<_, _>>()?,
            transaction_data_xdr: result
                .transaction_data
                .as_ref()
                .map(|d| encode(d, "SorobanTransactionData"))
                .transpose()?,
            cpu_instructions: result.simulated_instructions,
            memory_bytes: result.simulated_memory,
            modified_entries,
            budget,
        })
    }

    fn contract_instance_key(&self, contract_id: [u8; 32]) -> Vec<u8> {
        LedgerKey::ContractData(LedgerKeyContractData {
            contract: ScAddress::Contract(Hash(contract_id).into()),
            key: ScVal::LedgerKeyContractInstance,
            durability: ContractDataDurability::Persistent,
        })
        .to_xdr(Limits::none())
        .expect("a contract instance key always encodes")
    }

    fn swap(
        &self,
        instance_entry_xdr: &[u8],
        wasm_hash: [u8; 32],
    ) -> Result<SwapResultBytes, LaneError> {
        let mut entry: LedgerEntry = decode(instance_entry_xdr, "LedgerEntry")?;
        let LedgerEntryData::ContractData(data) = &mut entry.data else {
            return Err(LaneError::NotAContractInstance);
        };
        if data.key != ScVal::LedgerKeyContractInstance {
            return Err(LaneError::NotAContractInstance);
        }
        let ScVal::ContractInstance(instance) = &mut data.val else {
            return Err(LaneError::NotAContractInstance);
        };
        let previous = match &instance.executable {
            ContractExecutable::Wasm(Hash(previous)) => Some(*previous),
            ContractExecutable::ExternalRef(_) => None,
            ContractExecutable::StellarAsset => return Err(LaneError::NotAContractInstance),
        };
        instance.executable = ContractExecutable::Wasm(Hash(wasm_hash));
        Ok(SwapResultBytes {
            entry_xdr: encode(&entry, "LedgerEntry")?,
            previous_wasm_hash: previous,
        })
    }

    fn retarget_external_ref(
        &self,
        reference_entry_xdr: &[u8],
        wasm_hash: [u8; 32],
    ) -> Result<SwapResultBytes, LaneError> {
        let mut entry: LedgerEntry = decode(reference_entry_xdr, "LedgerEntry")?;
        let LedgerEntryData::ContractData(data) = &mut entry.data else {
            return Err(invalid("executable reference entry"));
        };
        let previous = match &data.val {
            ScVal::Bytes(bytes) => bytes.as_slice().try_into().ok(),
            _ => return Err(invalid("executable reference entry holding a WASM hash")),
        };
        data.val = ScVal::Bytes(
            wasm_hash
                .to_vec()
                .try_into()
                .map_err(|_| invalid("WASM hash"))?,
        );
        Ok(SwapResultBytes {
            entry_xdr: encode(&entry, "LedgerEntry")?,
            previous_wasm_hash: previous,
        })
    }

    fn spec_entries(&self, wasm: &[u8]) -> Result<Vec<Vec<u8>>, LaneError> {
        let mut entries = Vec::new();
        for payload in custom_sections(wasm, SPEC_SECTION)? {
            let mut reader = xdr_reader(payload);
            for entry in ScSpecEntry::read_xdr_iter(&mut reader) {
                let entry =
                    entry.map_err(|e| LaneError::InvalidWasm(format!("{SPEC_SECTION}: {e}")))?;
                entries.push(encode(&entry, "ScSpecEntry")?);
            }
        }
        Ok(entries)
    }

    fn ledger_keys(&self, request: &KeyRequest) -> Result<Vec<DerivedKey>, LaneError> {
        let key = |kind: &'static str,
                   subject: String,
                   key: LedgerKey|
         -> Result<DerivedKey, LaneError> {
            Ok(DerivedKey {
                kind,
                subject,
                key_xdr: encode(&key, "LedgerKey")?,
            })
        };
        Ok(match request {
            KeyRequest::ContractInstance { contract_id } => {
                let ScAddress::Contract(ContractId(Hash(id))) = contract_address(contract_id)?
                else {
                    unreachable!("contract_address only returns contracts")
                };
                vec![DerivedKey {
                    kind: "contract_instance",
                    subject: contract_id.clone(),
                    key_xdr: self.contract_instance_key(id),
                }]
            }
            KeyRequest::ContractCode { wasm_hash } => vec![key(
                "contract_code",
                hex(wasm_hash),
                LedgerKey::ContractCode(LedgerKeyContractCode {
                    hash: Hash(*wasm_hash),
                }),
            )?],
            KeyRequest::Account { account_id } => {
                let parsed =
                    AccountId::from_str(account_id).map_err(|e| LaneError::InvalidInput {
                        what: "account id",
                        detail: e.to_string(),
                    })?;
                vec![key(
                    "account",
                    account_id.clone(),
                    LedgerKey::Account(LedgerKeyAccount { account_id: parsed }),
                )?]
            }
            KeyRequest::ConfigSetting { setting } => {
                let id = ConfigSettingId::VARIANTS
                    .iter()
                    .copied()
                    .find(|id| id.name() == setting)
                    .ok_or_else(|| LaneError::InvalidInput {
                        what: "config setting",
                        detail: format!("no ConfigSettingId named `{setting}`"),
                    })?;
                vec![config_setting_key(id)?]
            }
            KeyRequest::NetworkConfig => NETWORK_CONFIG_SETTINGS
                .iter()
                .map(|id| config_setting_key(*id))
                .collect::<Result<_, _>>()?,
        })
    }

    fn decode_transaction(
        &self,
        envelope_xdr: &[u8],
        meta_xdr: Option<&[u8]>,
    ) -> Result<serde_json::Value, LaneError> {
        let envelope: TransactionEnvelope = decode(envelope_xdr, "TransactionEnvelope")?;
        let meta = meta_xdr
            .map(|bytes| decode::<TransactionMeta>(bytes, "TransactionMeta"))
            .transpose()?;

        // A fee bump only changes who pays; what ran is the inner transaction.
        let (fee_bump, source, operations) = match &envelope {
            TransactionEnvelope::TxV0(v0) => (
                false,
                MuxedAccount::Ed25519(v0.tx.source_account_ed25519.clone()),
                &v0.tx.operations,
            ),
            TransactionEnvelope::Tx(v1) => (false, v1.tx.source_account.clone(), &v1.tx.operations),
            TransactionEnvelope::TxFeeBump(bump) => {
                let FeeBumpTransactionInnerTx::Tx(inner) = &bump.tx.inner_tx;
                (true, inner.tx.source_account.clone(), &inner.tx.operations)
            }
        };

        let mut out = json!({
            "source_account": source.to_string(),
            "fee_bump": fee_bump,
            "operation_count": operations.len(),
        });
        let transaction_data = match &envelope {
            TransactionEnvelope::TxV0(_) => None,
            TransactionEnvelope::Tx(v1) => match &v1.tx.ext {
                TransactionExt::V0 => None,
                TransactionExt::V1(data) => Some(data),
            },
            TransactionEnvelope::TxFeeBump(bump) => {
                let FeeBumpTransactionInnerTx::Tx(inner) = &bump.tx.inner_tx;
                match &inner.tx.ext {
                    TransactionExt::V0 => None,
                    TransactionExt::V1(data) => Some(data),
                }
            }
        };
        if let Some(data) = transaction_data {
            out["transaction_data_xdr"] =
                json!(base64(&encode(data, "SorobanTransactionData")?));
        }
        // A Soroban transaction carries exactly one operation.
        let invoke = match operations.as_slice() {
            [op] => match &op.body {
                OperationBody::InvokeHostFunction(invoke) => Some((op, invoke)),
                _ => None,
            },
            _ => None,
        };
        match invoke {
            None => {
                out["host_function"] = json!({
                    "kind": null,
                    "replayable": false,
                    "reason": "not a Soroban transaction: it needs exactly one InvokeHostFunction operation",
                });
                out["auth"] = json!([]);
            }
            Some((op, invoke)) => {
                if let Some(op_source) = &op.source_account {
                    out["operation_source_account"] = json!(op_source.to_string());
                }
                out["host_function"] = host_function_json(&invoke.host_function)?;
                out["auth"] = invoke
                    .auth
                    .iter()
                    .map(auth_json)
                    .collect::<Result<Vec<_>, _>>()?
                    .into();
            }
        }
        if let Some(meta) = &meta {
            out["result"] = meta_json(meta)?;
        }
        Ok(out)
    }

    fn inspect_wasm(&self, wasm: &[u8]) -> Result<WasmInspection, LaneError> {
        let sections = wasm_sections(wasm)?;
        let mut custom_sections = Vec::new();
        let mut env_meta = Vec::new();
        let mut exports = Vec::new();
        let mut imports = Vec::new();
        for (id, payload) in sections {
            match id {
                SECTION_CUSTOM => {
                    let mut at = 0;
                    let name = read_name(payload, &mut at)?;
                    if name == ENV_META_SECTION {
                        env_meta.push(&payload[at..]);
                    }
                    custom_sections.push(name);
                }
                SECTION_IMPORT => imports = read_imports(payload)?,
                SECTION_EXPORT => exports = read_function_exports(payload)?,
                _ => {}
            }
        }

        let mut interface_version = None;
        for payload in env_meta {
            let mut reader = xdr_reader(payload);
            for entry in ScEnvMetaEntry::read_xdr_iter(&mut reader) {
                let entry = entry
                    .map_err(|e| LaneError::InvalidWasm(format!("{ENV_META_SECTION}: {e}")))?;
                let ScEnvMetaEntry::ScEnvMetaKindInterfaceVersion(version) = entry;
                interface_version = Some(InterfaceVersion {
                    protocol: version.protocol,
                    pre_release: version.pre_release,
                });
            }
        }

        let upgradeable = upgradeability(&imports);
        Ok(WasmInspection {
            wasm_hash: Sha256::digest(wasm).into(),
            size_bytes: wasm.len(),
            custom_sections,
            interface_version,
            exports,
            imports,
            upgradeable,
        })
    }

    fn assemble_entry(
        &self,
        data_xdr: &[u8],
        last_modified_ledger_seq: u32,
        ext_xdr: Option<&[u8]>,
    ) -> Result<Vec<u8>, LaneError> {
        let data: LedgerEntryData = decode(data_xdr, "LedgerEntryData")?;
        let ext = match ext_xdr {
            Some(bytes) => decode(bytes, "LedgerEntryExt")?,
            None => LedgerEntryExt::V0,
        };
        encode(
            &LedgerEntry {
                last_modified_ledger_seq,
                data,
                ext,
            },
            "LedgerEntry",
        )
    }

    fn invoke_contract(
        &self,
        contract_id: &str,
        function: &str,
        args_xdr: &[Vec<u8>],
    ) -> Result<Vec<u8>, LaneError> {
        let args: Vec<ScVal> = args_xdr
            .iter()
            .map(|a| decode(a, "ScVal"))
            .collect::<Result<_, _>>()?;
        let function_name = ScSymbol(StringM::try_from(function.as_bytes().to_vec()).map_err(
            |_| LaneError::InvalidInput {
                what: "function",
                detail: "a function name is at most 32 characters".into(),
            },
        )?);
        encode(
            &HostFunction::InvokeContract(InvokeContractArgs {
                contract_address: contract_address(contract_id)?,
                function_name,
                args: args.try_into().map_err(|_| invalid("ScVal arguments"))?,
            }),
            "HostFunction",
        )
    }

    fn account_id(&self, strkey: &str) -> Result<Vec<u8>, LaneError> {
        let account = AccountId::from_str(strkey).map_err(|e| LaneError::InvalidInput {
            what: "account id",
            detail: e.to_string(),
        })?;
        encode(&account, "AccountId")
    }

    fn invocation_envelope(
        &self,
        host_function_xdr: &[u8],
        source_account_xdr: &[u8],
    ) -> Result<Vec<u8>, LaneError> {
        use soroban_env_host::xdr::{
            InvokeHostFunctionOp, Memo, Operation, Preconditions, SequenceNumber, Transaction,
            TransactionExt, TransactionV1Envelope, Uint256,
        };
        let host_function: HostFunction = decode(host_function_xdr, "HostFunction")?;
        let AccountId(soroban_env_host::xdr::PublicKey::PublicKeyTypeEd25519(Uint256(key))) =
            decode(source_account_xdr, "AccountId")?;
        let op = Operation {
            source_account: None,
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function,
                auth: Default::default(),
            }),
        };
        let envelope = TransactionEnvelope::Tx(TransactionV1Envelope {
            tx: Transaction {
                source_account: MuxedAccount::Ed25519(Uint256(key)),
                fee: 100,
                seq_num: SequenceNumber(1),
                cond: Preconditions::None,
                memo: Memo::None,
                operations: vec![op].try_into().map_err(|_| invalid("Operation"))?,
                ext: TransactionExt::V0,
            },
            signatures: Default::default(),
        });
        encode(&envelope, "TransactionEnvelope")
    }

    fn decode_auth(&self, auth_xdr: &[u8]) -> Result<Value, LaneError> {
        let entry: SorobanAuthorizationEntry = decode(auth_xdr, "SorobanAuthorizationEntry")?;
        let mut out = auth_json(&entry)?;
        if let Some(object) = out.as_object_mut() {
            object.remove("entry_xdr");
        }
        Ok(out)
    }

    fn transaction_resources(&self, data_xdr: &[u8]) -> Result<TransactionResources, LaneError> {
        let data: SorobanTransactionData = decode(data_xdr, "SorobanTransactionData")?;
        let keys = |keys: &[LedgerKey]| -> Result<Vec<Vec<u8>>, LaneError> {
            keys.iter().map(|k| encode(k, "LedgerKey")).collect()
        };
        Ok(TransactionResources {
            instructions: data.resources.instructions,
            disk_read_bytes: data.resources.disk_read_bytes,
            write_bytes: data.resources.write_bytes,
            read_only: keys(&data.resources.footprint.read_only)?,
            read_write: keys(&data.resources.footprint.read_write)?,
            resource_fee: data.resource_fee,
        })
    }

    fn diff_values(&self, a: &DiffSide, b: &DiffSide, rules: &DiffRules) -> Result<Value, LaneError> {
        let spec = match &rules.spec_wasm {
            Some(wasm) => spec::Spec::from_wasm(wasm)?,
            None => spec::Spec { entries: Vec::new() },
        };
        let patterns = rules
            .ignore_storage
            .iter()
            .enumerate()
            .map(|(i, p)| spec.storage_pattern(p, &format!("rules.ignore_storage[{i}]")))
            .collect::<Result<Vec<_>, _>>()?;
        let rules = diff::Rules { events: &rules.ignore_events, storage: &patterns };
        diff::values(a, b, &rules, &|key| self.describe_key(key), &|entry| self.describe_entry(entry, None))
    }

    fn layout_check(
        &self,
        old_wasm: &[u8],
        new_wasm: &[u8],
        entries: &[(Vec<u8>, Vec<u8>)],
        replays: &[LayoutReplay],
    ) -> Result<Value, LaneError> {
        let (old, new) = (spec::Spec::from_wasm(old_wasm)?, spec::Spec::from_wasm(new_wasm)?);
        let sparse = self
            .inspect_wasm(new_wasm)?
            .imports
            .iter()
            .any(|(m, n)| m == "m" && n == "c");
        let mut findings = Vec::new();
        for f in layout::static_findings(&old, &new, sparse, entries)? {
            findings.push(json!({
                "key": self.describe_key(&f.key_xdr),
                "key_xdr": base64(&f.key_xdr),
                "decoded_key": f.decoded_key,
                "in_instance": f.inner_key.is_some(),
                "udt": f.udt,
                "reason": f.reason,
                "evidence": "static",
            }));
        }
        // A replay that failed reading a value, on keys the deployed code
        // read that hold a type the new spec defines differently: a host
        // conversion error (Value, Object), or the trap a contract built
        // with sparse decoding hits when a required field reads as Void and
        // the SDK panics (WasmVm, InvalidAction).
        let typed = layout::typed_keys(&old, entries)?;
        let changed = |udt: &str| layout::definition(&old, udt) != layout::definition(&new, udt);
        for r in replays {
            let reading = r.error.starts_with("Error(Value,")
                || r.error.starts_with("Error(Object,")
                || r.error == "Error(WasmVm, InvalidAction)";
            if !reading {
                continue;
            }
            for (key, decoded, udt) in typed.iter().filter(|(k, _, u)| r.keys.contains(k) && changed(u)) {
                findings.push(json!({
                    "key": self.describe_key(key),
                    "key_xdr": base64(key),
                    "decoded_key": decoded,
                    "udt": udt,
                    "reason": format!("`{}` failed on the new build with {} after the deployed code read this key on the same call", r.name, r.error),
                    "evidence": "replay",
                }));
            }
        }
        let unmatched = layout::unmatched_values(&old, entries)?;
        Ok(json!({
            "compatible": findings.is_empty(),
            "sparse_decoding": sparse,
            "findings": findings,
            "checked": entries.len(),
            "unmatched_values": unmatched,
        }))
    }

    fn describe_key(&self, key_xdr: &[u8]) -> String {
        let Ok(key) = decode::<LedgerKey>(key_xdr, "LedgerKey") else {
            return "an undecodable ledger key".into();
        };
        match &key {
            LedgerKey::ContractData(data) => {
                let value = spec::generic(&data.key)
                    .map(|v| v.to_string())
                    .unwrap_or_else(|_| data.key.name().to_string());
                let what = if data.key == ScVal::LedgerKeyContractInstance {
                    "instance".to_string()
                } else {
                    format!("{} data {value}", data.durability.name().to_lowercase())
                };
                format!("{} {what}", data.contract)
            }
            LedgerKey::ContractCode(code) => format!("contract code {}", hex(&code.hash.0)),
            LedgerKey::Account(account) => format!("account {}", account.account_id),
            LedgerKey::ConfigSetting(setting) => {
                format!("config setting {}", setting.config_setting_id.name())
            }
            other => other.name().to_string(),
        }
    }

    fn describe_entry(&self, entry_xdr: &[u8], wasm: Option<&[u8]>) -> Result<Value, LaneError> {
        let entry: LedgerEntry = decode(entry_xdr, "LedgerEntry")?;
        // The spec storage_override reads keys with; none without the code.
        let spec = wasm
            .and_then(|w| spec::Spec::from_wasm(w).ok())
            .unwrap_or(spec::Spec { entries: Vec::new() });
        let plain = |val: &ScVal| spec::generic(val).unwrap_or_else(|_| json!(val.name()));
        Ok(match &entry.data {
            LedgerEntryData::ContractData(data) => match &data.val {
                ScVal::ContractInstance(instance) => json!({
                    "kind": "instance",
                    "contract": data.contract.to_string(),
                    "executable": match &instance.executable {
                        ContractExecutable::Wasm(hash) => format!("wasm {}", hex(&hash.0)),
                        ContractExecutable::StellarAsset => "stellar_asset".to_string(),
                        ContractExecutable::ExternalRef(_) => "external_ref".to_string(),
                    },
                    "storage": instance.storage.as_ref().map_or_else(Vec::new, |map| {
                        map.iter()
                            .map(|item| json!({
                                "key": plain(&item.key),
                                "key_expression": spec.key_expression(&item.key),
                                "value": plain(&item.val),
                            }))
                            .collect()
                    }),
                }),
                val => json!({
                    "kind": "contract_data",
                    "contract": data.contract.to_string(),
                    "durability": data.durability.name().to_lowercase(),
                    "key": plain(&data.key),
                    "key_expression": spec.key_expression(&data.key),
                    "value": plain(val),
                }),
            },
            LedgerEntryData::ContractCode(code) => json!({
                "kind": "contract_code",
                "hash": hex(&code.hash.0),
                "bytes": code.code.len(),
            }),
            other => json!({ "kind": other.name() }),
        })
    }

    fn override_storage(&self, req: &StorageOverride) -> Result<StorageWrite, LaneError> {
        let spec = match req.wasm {
            Some(wasm) => spec::Spec::from_wasm(wasm)?,
            None => spec::Spec { entries: Vec::new() },
        };
        let key = spec.storage_val(req.key, "key")?;
        let value = req.value.map(|v| spec.storage_val(v, "value")).transpose()?;
        let contract = contract_address(req.contract_id)?;
        let plain = |val: &ScVal| spec::generic(val).map_or_else(|_| val.name().to_string(), |v| v.to_string());
        let durability = match req.durability {
            Durability::Persistent => ContractDataDurability::Persistent,
            Durability::Temporary => ContractDataDurability::Temporary,
            Durability::Instance => {
                let Some(raw) = req.instance_entry else {
                    return Err(LaneError::InvalidInput {
                        what: "contract_id",
                        detail: "the contract has no instance in this ledger".into(),
                    });
                };
                let mut entry: LedgerEntry = decode(raw, "LedgerEntry")?;
                let LedgerEntryData::ContractData(data) = &mut entry.data else {
                    return Err(LaneError::NotAContractInstance);
                };
                let ScVal::ContractInstance(instance) = &mut data.val else {
                    return Err(LaneError::NotAContractInstance);
                };
                let mut items: Vec<ScMapEntry> = instance
                    .storage
                    .take()
                    .map(|m| m.0.into_vec())
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|item| item.key != key)
                    .collect();
                if let Some(val) = value {
                    items.push(ScMapEntry { key: key.clone(), val });
                }
                instance.storage = Some(ScMap::sorted_from(items).map_err(|_| invalid("instance storage"))?);
                let key_xdr = encode(&entry.to_key(), "LedgerKey")?;
                return Ok(StorageWrite {
                    key_xdr,
                    entry_xdr: Some(encode(&entry, "LedgerEntry")?),
                    describe: format!("instance storage {}", plain(&key)),
                });
            }
        };
        let ledger_key = LedgerKey::ContractData(LedgerKeyContractData {
            contract: contract.clone(),
            key: key.clone(),
            durability,
        });
        let entry_xdr = value
            .map(|val| {
                encode(
                    &LedgerEntry {
                        last_modified_ledger_seq: 0,
                        data: LedgerEntryData::ContractData(ContractDataEntry {
                            ext: ExtensionPoint::V0,
                            contract,
                            key: key.clone(),
                            durability,
                            val,
                        }),
                        ext: LedgerEntryExt::V0,
                    },
                    "LedgerEntry",
                )
            })
            .transpose()?;
        let key_xdr = encode(&ledger_key, "LedgerKey")?;
        Ok(StorageWrite {
            describe: self.describe_key(&key_xdr),
            key_xdr,
            entry_xdr,
        })
    }

    fn instance_owner(&self, key_xdr: &[u8]) -> Option<String> {
        match decode::<LedgerKey>(key_xdr, "LedgerKey").ok()? {
            LedgerKey::ContractData(LedgerKeyContractData {
                contract: contract @ ScAddress::Contract(_),
                key: ScVal::LedgerKeyContractInstance,
                ..
            }) => Some(contract.to_string()),
            _ => None,
        }
    }

    fn key_contract(&self, key_xdr: &[u8]) -> Option<String> {
        match decode::<LedgerKey>(key_xdr, "LedgerKey").ok()? {
            // An account's auth nonce is contract data too, owned by no
            // contract.
            LedgerKey::ContractData(LedgerKeyContractData {
                contract: contract @ ScAddress::Contract(_),
                ..
            }) => Some(contract.to_string()),
            _ => None,
        }
    }

    fn trace_calls(&self, diagnostic_events_xdr: &[Vec<u8>]) -> Vec<TraceCall> {
        trace_calls(diagnostic_events_xdr)
    }

    fn install(&self, wasm: &[u8], contract_id: Option<&str>) -> Result<Installed, LaneError> {
        if wasm.len() < 8 || &wasm[..4] != b"\0asm" {
            return Err(LaneError::InvalidWasm(
                "missing the WASM magic header".into(),
            ));
        }
        let wasm_hash: [u8; 32] = Sha256::digest(wasm).into();
        let address = match contract_id {
            Some(id) => contract_address(id)?,
            // A stable id per executable, so installing the same WASM twice
            // in a session addresses the same contract.
            None => {
                let mut seed = Sha256::new();
                seed.update(b"signet-sandbox-install");
                seed.update(wasm_hash);
                ScAddress::Contract(ContractId(Hash(seed.finalize().into())))
            }
        };
        let ScAddress::Contract(ContractId(Hash(id))) = &address else {
            unreachable!("contract_address only returns contracts")
        };
        let code_key = LedgerKey::ContractCode(LedgerKeyContractCode {
            hash: Hash(wasm_hash),
        });
        let code = LedgerEntry {
            last_modified_ledger_seq: 0,
            data: LedgerEntryData::ContractCode(ContractCodeEntry {
                ext: ContractCodeEntryExt::V0,
                hash: Hash(wasm_hash),
                code: wasm
                    .to_vec()
                    .try_into()
                    .map_err(|_| invalid("ContractCode"))?,
            }),
            ext: LedgerEntryExt::V0,
        };
        let instance = LedgerEntry {
            last_modified_ledger_seq: 0,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract: address.clone(),
                key: ScVal::LedgerKeyContractInstance,
                durability: ContractDataDurability::Persistent,
                val: ScVal::ContractInstance(ScContractInstance {
                    executable: ContractExecutable::Wasm(Hash(wasm_hash)),
                    storage: None,
                }),
            }),
            ext: LedgerEntryExt::V0,
        };
        Ok(Installed {
            contract_id: address.to_string(),
            wasm_hash,
            entries: vec![
                (
                    encode(&code_key, "LedgerKey")?,
                    encode(&code, "LedgerEntry")?,
                ),
                (
                    self.contract_instance_key(*id),
                    encode(&instance, "LedgerEntry")?,
                ),
            ],
        })
    }

    fn instance_info(&self, entry_xdr: &[u8]) -> Result<InstanceInfo, LaneError> {
        let entry: LedgerEntry = decode(entry_xdr, "LedgerEntry")?;
        let LedgerEntryData::ContractData(data) = &entry.data else {
            return Err(LaneError::NotAContractInstance);
        };
        let ScVal::ContractInstance(instance) = &data.val else {
            return Err(LaneError::NotAContractInstance);
        };
        let (executable, wasm_hash, external_ref) = match &instance.executable {
            ContractExecutable::Wasm(Hash(hash)) => ("wasm", Some(*hash), None),
            ContractExecutable::StellarAsset => ("stellar_asset", None, None),
            // CAP-85: the owner keeps the WASM hash in a persistent entry
            // keyed by the tag, the key the host itself resolves.
            ContractExecutable::ExternalRef(external) => {
                let key = LedgerKey::ContractData(LedgerKeyContractData {
                    contract: external.executable_owner.clone(),
                    key: ScVal::ExecutableTag(external.tag.clone()),
                    durability: ContractDataDurability::Persistent,
                });
                (
                    "external_ref",
                    None,
                    Some(ExternalRef {
                        owner: external.executable_owner.to_string(),
                        tag: external.tag.to_utf8_string_lossy(),
                        key_xdr: encode(&key, "LedgerKey")?,
                    }),
                )
            }
        };
        // A SAC's METADATA, as the host writes it: { decimal, name, symbol },
        // `name` being `native` or `CODE:ISSUER`.
        let asset = (executable == "stellar_asset")
            .then(|| {
                instance.storage.as_ref()?.iter().find_map(|item| {
                    let ScVal::Symbol(key) = &item.key else { return None };
                    if key.to_utf8_string_lossy() != "METADATA" {
                        return None;
                    }
                    let ScVal::Map(Some(fields)) = &item.val else { return None };
                    fields.iter().find_map(|f| match (&f.key, &f.val) {
                        (ScVal::Symbol(k), ScVal::String(v)) if k.to_utf8_string_lossy() == "name" => {
                            Some(v.to_utf8_string_lossy())
                        }
                        _ => None,
                    })
                })
            })
            .flatten();
        Ok(InstanceInfo {
            executable,
            wasm_hash,
            external_ref,
            storage_entries: instance.storage.as_ref().map_or(0, |m| m.len()),
            asset,
        })
    }

    fn external_ref_wasm_hash(&self, entry_xdr: &[u8]) -> Result<[u8; 32], LaneError> {
        let entry: LedgerEntry = decode(entry_xdr, "LedgerEntry")?;
        let LedgerEntryData::ContractData(data) = &entry.data else {
            return Err(invalid("executable reference entry"));
        };
        match &data.val {
            ScVal::Bytes(bytes) => bytes
                .as_slice()
                .try_into()
                .map_err(|_| invalid("32-byte WASM hash")),
            _ => Err(invalid("executable reference entry holding a WASM hash")),
        }
    }

    fn code_wasm(&self, entry_xdr: &[u8]) -> Result<Vec<u8>, LaneError> {
        let entry: LedgerEntry = decode(entry_xdr, "LedgerEntry")?;
        match entry.data {
            LedgerEntryData::ContractCode(code) => Ok(code.code.to_vec()),
            _ => Err(invalid("ContractCode LedgerEntry")),
        }
    }

    fn spec_document(&self, wasm: &[u8]) -> Result<Value, LaneError> {
        spec::spec_json(wasm)
    }

    fn encode_args(
        &self,
        wasm: &[u8],
        function: &str,
        args: &Value,
    ) -> Result<Vec<Vec<u8>>, LaneError> {
        let spec = spec::Spec::from_wasm(wasm)?;
        spec.encode_args(function, args)?
            .iter()
            .map(|v| encode(v, "ScVal"))
            .collect()
    }

    fn decode(
        &self,
        wasm: &[u8],
        target: DecodeTarget<'_>,
        xdr: &[u8],
    ) -> Result<Value, LaneError> {
        let spec = spec::Spec::from_wasm(wasm)?;
        match target {
            DecodeTarget::Return(function) => spec.decode_return(function, &decode(xdr, "ScVal")?),
            DecodeTarget::Type(name) => spec.decode_as(name, &decode(xdr, "ScVal")?),
            DecodeTarget::Event => spec.decode_event(&decode(xdr, "ContractEvent")?),
        }
    }

    fn error_cases(&self, wasm: &[u8], code: u32) -> Result<Vec<ErrorCase>, LaneError> {
        let spec = spec::Spec::from_wasm(wasm)?;
        Ok(spec
            .error_cases(code)
            .into_iter()
            .map(|(enum_name, name, doc)| ErrorCase {
                enum_name,
                name,
                code,
                doc,
            })
            .collect())
    }

    fn read_snapshot(&self, text: &str) -> Result<SnapshotBytes, String> {
        let raw: RawLedgerSnapshot = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let network_id = raw.network_id.to_bytes()?;
        let items: Vec<(LedgerKey, Box<LedgerEntry>, Option<u32>)> = match raw.ledger_entries {
            RawLedgerEntries::V2(entries) => entries
                .into_iter()
                .map(|ext| (ext.entry.to_key(), ext.entry, ext.live_until))
                .collect(),
            RawLedgerEntries::V1(entries) => entries
                .into_iter()
                .map(|(k, (e, live_until))| (*k, e, live_until))
                .collect(),
        };
        let mut entries = Vec::with_capacity(items.len());
        for (key, entry, live_until) in items {
            let encode = |what: &str, r: Result<Vec<u8>, _>| {
                r.map_err(|e: soroban_env_host::xdr::Error| format!("{what}: {e}"))
            };
            entries.push(SnapshotEntryBytes {
                key_xdr: encode("key", key.to_xdr(Limits::none()))?,
                data_xdr: encode("entry", entry.data.to_xdr(Limits::none()))?,
                ext_xdr: encode("entry ext", entry.ext.to_xdr(Limits::none()))?,
                last_modified_ledger_seq: entry.last_modified_ledger_seq,
                live_until,
            });
        }
        Ok(SnapshotBytes {
            protocol_version: raw.protocol_version,
            sequence_number: raw.sequence_number,
            timestamp: raw.timestamp,
            network_id,
            base_reserve: raw.base_reserve,
            min_persistent_entry_ttl: raw.min_persistent_entry_ttl,
            min_temp_entry_ttl: raw.min_temp_entry_ttl,
            max_entry_ttl: raw.max_entry_ttl,
            entries,
        })
    }
}

#[derive(serde::Deserialize)]
struct RawLedgerSnapshot {
    protocol_version: u32,
    sequence_number: u32,
    timestamp: u64,
    network_id: RawNetworkId,
    base_reserve: u32,
    min_persistent_entry_ttl: u32,
    min_temp_entry_ttl: u32,
    max_entry_ttl: u32,
    ledger_entries: RawLedgerEntries,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum RawNetworkId {
    Hex(String),
    Bytes([u8; 32]),
}

impl RawNetworkId {
    fn to_bytes(&self) -> Result<[u8; 32], String> {
        match self {
            RawNetworkId::Bytes(b) => Ok(*b),
            RawNetworkId::Hex(s) => {
                let s = s.trim();
                if s.len() != 64 {
                    return Err(format!("network_id must be 64 hex characters, got {}", s.len()));
                }
                let mut out = [0u8; 32];
                for (i, chunk) in s.as_bytes().as_chunks::<2>().0.iter().enumerate() {
                    let hex_str = std::str::from_utf8(chunk).map_err(|e| e.to_string())?;
                    out[i] = u8::from_str_radix(hex_str, 16).map_err(|e| e.to_string())?;
                }
                Ok(out)
            }
        }
    }
}

type RawLedgerEntryV1 = (Box<LedgerKey>, (Box<LedgerEntry>, Option<u32>));

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum RawLedgerEntries {
    V2(Vec<RawLedgerEntryExt>),
    V1(Vec<RawLedgerEntryV1>),
}

#[derive(serde::Deserialize)]
struct RawLedgerEntryExt {
    entry: Box<LedgerEntry>,
    live_until: Option<u32>,
}

// ─── XDR helpers (#532) ────────────────────────────────────────────────────────

/// Custom WASM section that holds the environment meta (interface version).
const ENV_META_SECTION: &str = "contractenvmetav0";

/// WASM section ids `inspect_wasm` reads.
const SECTION_CUSTOM: u8 = 0;
const SECTION_IMPORT: u8 = 2;
const SECTION_EXPORT: u8 = 7;

/// The `ConfigSetting` entries `NetworkConfig::load_from_snapshot` reads, in
/// the order it reads them (soroban-simulation 28.0.2, `network_config.rs`).
/// A fork that fetches exactly these can build the lane's `NetworkConfig`.
const NETWORK_CONFIG_SETTINGS: [ConfigSettingId; 10] = [
    ConfigSettingId::ContractComputeV0,
    ConfigSettingId::ContractLedgerCostV0,
    ConfigSettingId::ContractLedgerCostExtV0,
    ConfigSettingId::ContractHistoricalDataV0,
    ConfigSettingId::ContractEventsV0,
    ConfigSettingId::ContractBandwidthV0,
    ConfigSettingId::StateArchival,
    ConfigSettingId::ContractCostParamsCpuInstructions,
    ConfigSettingId::ContractCostParamsMemoryBytes,
    ConfigSettingId::LiveSorobanStateSizeWindow,
];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn base64(bytes: &[u8]) -> String {
    BASE64.encode(bytes)
}

/// A `C...` strkey as an `ScAddress::Contract`.
fn contract_address(strkey: &str) -> Result<ScAddress, LaneError> {
    let invalid = |detail: String| LaneError::InvalidInput {
        what: "contract id",
        detail,
    };
    match ScAddress::from_str(strkey) {
        Ok(address @ ScAddress::Contract(_)) => Ok(address),
        Ok(_) => Err(invalid("not a contract strkey (C...)".into())),
        Err(e) => Err(invalid(e.to_string())),
    }
}

fn config_setting_key(id: ConfigSettingId) -> Result<DerivedKey, LaneError> {
    Ok(DerivedKey {
        kind: "config_setting",
        subject: id.name().to_string(),
        key_xdr: encode(
            &LedgerKey::ConfigSetting(LedgerKeyConfigSetting {
                config_setting_id: id,
            }),
            "LedgerKey",
        )?,
    })
}

/// Every section of a module as `(id, payload)`, in file order.
fn wasm_sections(wasm: &[u8]) -> Result<Vec<(u8, &[u8])>, LaneError> {
    if wasm.len() < 8 || &wasm[..4] != b"\0asm" {
        return Err(LaneError::InvalidWasm(
            "missing the WASM magic header".into(),
        ));
    }
    let mut at = 8;
    let mut sections = Vec::new();
    while at < wasm.len() {
        let id = wasm[at];
        at += 1;
        let size = read_leb_u32(wasm, &mut at)? as usize;
        let end = at
            .checked_add(size)
            .filter(|end| *end <= wasm.len())
            .ok_or_else(|| LaneError::InvalidWasm("section runs past the end".into()))?;
        sections.push((id, &wasm[at..end]));
        at = end;
    }
    Ok(sections)
}

/// A length-prefixed UTF-8 name at `*at`.
fn read_name(bytes: &[u8], at: &mut usize) -> Result<String, LaneError> {
    let len = read_leb_u32(bytes, at)? as usize;
    let end = at
        .checked_add(len)
        .filter(|end| *end <= bytes.len())
        .ok_or_else(|| LaneError::InvalidWasm("name runs past its section".into()))?;
    let name = std::str::from_utf8(&bytes[*at..end])
        .map_err(|_| LaneError::InvalidWasm("name is not UTF-8".into()))?
        .to_string();
    *at = end;
    Ok(name)
}

fn read_byte(bytes: &[u8], at: &mut usize) -> Result<u8, LaneError> {
    let byte = *bytes
        .get(*at)
        .ok_or_else(|| LaneError::InvalidWasm("section is truncated".into()))?;
    *at += 1;
    Ok(byte)
}

/// Skip a table or memory `limits`: a flag byte, the minimum, and the maximum
/// when bit 0 of the flag is set.
fn skip_limits(bytes: &[u8], at: &mut usize) -> Result<(), LaneError> {
    let flags = read_byte(bytes, at)?;
    read_leb_u32(bytes, at)?;
    if flags & 1 != 0 {
        read_leb_u32(bytes, at)?;
    }
    Ok(())
}

/// The import section's function imports as `(module, name)`.
fn read_imports(payload: &[u8]) -> Result<Vec<(String, String)>, LaneError> {
    let mut at = 0;
    let count = read_leb_u32(payload, &mut at)?;
    let mut functions = Vec::new();
    for _ in 0..count {
        let module = read_name(payload, &mut at)?;
        let name = read_name(payload, &mut at)?;
        match read_byte(payload, &mut at)? {
            // function: a type index
            0 => {
                read_leb_u32(payload, &mut at)?;
                functions.push((module, name));
            }
            // table: a reference type, then limits
            1 => {
                read_byte(payload, &mut at)?;
                skip_limits(payload, &mut at)?;
            }
            // memory
            2 => skip_limits(payload, &mut at)?,
            // global: a value type and a mutability flag
            3 => {
                read_byte(payload, &mut at)?;
                read_byte(payload, &mut at)?;
            }
            other => {
                return Err(LaneError::InvalidWasm(format!(
                    "unknown import kind {other}"
                )))
            }
        }
    }
    Ok(functions)
}

/// The export section's exported function names.
fn read_function_exports(payload: &[u8]) -> Result<Vec<String>, LaneError> {
    let mut at = 0;
    let count = read_leb_u32(payload, &mut at)?;
    let mut functions = Vec::new();
    for _ in 0..count {
        let name = read_name(payload, &mut at)?;
        let kind = read_byte(payload, &mut at)?;
        read_leb_u32(payload, &mut at)?;
        if kind == 0 {
            functions.push(name);
        }
    }
    Ok(functions)
}

/// The call tree from `fn_call` / `fn_return` diagnostics. A `fn_call`
/// event carries the calling contract, so a call that never returned (it
/// failed, and its caller caught that) is closed when its caller calls
/// again or returns; the latest `error` event inside it says why.
fn trace_calls(diagnostic_events_xdr: &[Vec<u8>]) -> Vec<TraceCall> {
    let mut calls: Vec<TraceCall> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut errors: Vec<Option<String>> = Vec::new();
    let close = |calls: &mut Vec<TraceCall>, errors: &[Option<String>], frame: usize| {
        let call = &mut calls[frame];
        if call.result_xdr.is_none() && call.error.is_none() {
            call.error = Some(
                errors[frame]
                    .clone()
                    .unwrap_or_else(|| "the call did not return".into()),
            );
        }
    };
    for raw in diagnostic_events_xdr {
        let Ok(event) = decode::<DiagnosticEvent>(raw, "DiagnosticEvent") else {
            continue;
        };
        let ContractEventBody::V0(body) = &event.event.body;
        let topic = |i: usize| body.topics.get(i);
        let symbol = |v: Option<&ScVal>| match v {
            Some(ScVal::Symbol(s)) => Some(s.to_utf8_string_lossy()),
            _ => None,
        };
        let emitter = event.event.contract_id.as_ref().map(contract_strkey);
        match symbol(topic(0)).as_deref() {
            Some("fn_call") => {
                let (Some(ScVal::Bytes(id)), Some(function)) = (topic(1), symbol(topic(2))) else {
                    continue;
                };
                let Ok(id) = <[u8; 32]>::try_from(id.as_slice()) else {
                    continue;
                };
                // Frames the caller is not in have finished, failing.
                while let Some(&top) = stack.last() {
                    if Some(&calls[top].contract) == emitter.as_ref() {
                        break;
                    }
                    stack.pop();
                    close(&mut calls, &errors, top);
                }
                let Ok(data_xdr) = encode(&body.data, "ScVal") else {
                    continue;
                };
                let items_xdr = match &body.data {
                    ScVal::Vec(Some(items)) => items.iter().map(|v| encode(v, "ScVal")).collect::<Result<_, _>>().ok(),
                    _ => None,
                };
                calls.push(TraceCall {
                    contract: contract_strkey(&ContractId(Hash(id))),
                    function,
                    parent: stack.last().copied(),
                    depth: stack.len() as u32,
                    data_xdr,
                    items_xdr,
                    result_xdr: None,
                    error: None,
                });
                errors.push(None);
                stack.push(calls.len() - 1);
            }
            Some("fn_return") => {
                let Some(function) = symbol(topic(1)) else {
                    continue;
                };
                let Some(at) = stack.iter().rposition(|&f| {
                    Some(&calls[f].contract) == emitter.as_ref() && calls[f].function == function
                }) else {
                    continue;
                };
                for frame in stack.split_off(at + 1).into_iter().rev() {
                    close(&mut calls, &errors, frame);
                }
                let frame = stack.pop().expect("found above");
                calls[frame].result_xdr = encode(&body.data, "ScVal").ok();
            }
            Some("error") => {
                if let (Some(&top), Some(ScVal::Error(e))) = (stack.last(), topic(1)) {
                    let (error_type, error_code) = spec::host_error_parts(e);
                    errors[top] = Some(if error_type == "Contract" {
                        format!("Error(Contract, #{error_code})")
                    } else {
                        format!("Error({error_type}, {error_code})")
                    });
                }
            }
            _ => {}
        }
    }
    while let Some(frame) = stack.pop() {
        close(&mut calls, &errors, frame);
    }
    calls
}

fn contract_strkey(id: &ContractId) -> String {
    ScAddress::Contract(id.clone()).to_string()
}

/// An `ScVal` as tagged JSON, `{"type": ..., "value": ...}`, for reading at a
/// glance: 64-bit and wider integers are decimal strings, bytes are hex, and
/// addresses are strkeys. A type with no plain form carries its XDR instead of
/// a `value`. This is a display form; `spec_decode_val` decodes by the
/// contract's own types (#545).
fn scval_json(value: &ScVal) -> Result<Value, LaneError> {
    let tagged = |ty: &str, value: Value| json!({ "type": ty, "value": value });
    Ok(match value {
        ScVal::Bool(b) => tagged("bool", json!(b)),
        ScVal::Void => tagged("void", Value::Null),
        ScVal::U32(n) => tagged("u32", json!(n)),
        ScVal::I32(n) => tagged("i32", json!(n)),
        ScVal::U64(n) => tagged("u64", json!(n.to_string())),
        ScVal::I64(n) => tagged("i64", json!(n.to_string())),
        ScVal::Timepoint(t) => tagged("timepoint", json!(t.0.to_string())),
        ScVal::Duration(d) => tagged("duration", json!(d.0.to_string())),
        ScVal::U128(parts) => {
            let n = (u128::from(parts.hi) << 64) | u128::from(parts.lo);
            tagged("u128", json!(n.to_string()))
        }
        ScVal::I128(parts) => {
            let n = (i128::from(parts.hi) << 64) | i128::from(parts.lo);
            tagged("i128", json!(n.to_string()))
        }
        ScVal::Bytes(bytes) => tagged("bytes", json!(hex(bytes.as_slice()))),
        ScVal::String(s) => tagged("string", json!(s.0.to_utf8_string_lossy())),
        ScVal::Symbol(s) => tagged("symbol", json!(s.0.to_utf8_string_lossy())),
        ScVal::Address(address) => tagged("address", json!(address.to_string())),
        ScVal::Error(error) => tagged("error", json!(format!("{error:?}"))),
        ScVal::Vec(items) => tagged(
            "vec",
            Value::Array(
                items
                    .iter()
                    .flat_map(|vec| vec.iter())
                    .map(scval_json)
                    .collect::<Result<_, _>>()?,
            ),
        ),
        ScVal::Map(entries) => tagged(
            "map",
            Value::Array(
                entries
                    .iter()
                    .flat_map(|map| map.iter())
                    .map(|entry| {
                        Ok(json!({ "key": scval_json(&entry.key)?, "value": scval_json(&entry.val)? }))
                    })
                    .collect::<Result<_, LaneError>>()?,
            ),
        ),
        other => json!({
            "type": other.name(),
            "xdr": base64(&encode(other, "ScVal")?),
        }),
    })
}

/// [`scval_json`] plus the value's own XDR, for values Go may pass on to
/// another verb.
fn scval_item(value: &ScVal) -> Result<Value, LaneError> {
    let mut item = scval_json(value)?;
    item["xdr"] = json!(base64(&encode(value, "ScVal")?));
    Ok(item)
}

fn host_function_json(host_function: &HostFunction) -> Result<Value, LaneError> {
    let not_replayable = |kind: &str| {
        json!({
            "kind": kind,
            "replayable": false,
            "reason": "only InvokeContract host functions can be replayed",
        })
    };
    Ok(match host_function {
        HostFunction::InvokeContract(call) => json!({
            "kind": "invoke_contract",
            "replayable": true,
            "contract_id": call.contract_address.to_string(),
            "function": call.function_name.0.to_utf8_string_lossy(),
            "args": call.args.iter().map(scval_item).collect::<Result<Vec<_>, _>>()?,
        }),
        HostFunction::CreateContract(_) => not_replayable("create_contract"),
        HostFunction::CreateContractV2(_) => not_replayable("create_contract_v2"),
        HostFunction::UploadContractWasm(_) => not_replayable("upload_contract_wasm"),
    })
}

fn authorized_function_json(function: &SorobanAuthorizedFunction) -> Value {
    match function {
        SorobanAuthorizedFunction::ContractFn(call) => json!({
            "kind": "contract_fn",
            "contract_id": call.contract_address.to_string(),
            "function": call.function_name.0.to_utf8_string_lossy(),
        }),
        SorobanAuthorizedFunction::CreateContractHostFn(_) => json!({ "kind": "create_contract" }),
        SorobanAuthorizedFunction::CreateContractV2HostFn(_) => {
            json!({ "kind": "create_contract_v2" })
        }
    }
}

/// One auth entry: whose authorization it is, what it authorizes at the root,
/// and the entry's XDR to hand back to the simulator.
fn auth_json(entry: &SorobanAuthorizationEntry) -> Result<Value, LaneError> {
    let (credentials, address) = match &entry.credentials {
        SorobanCredentials::SourceAccount => ("source_account", None),
        SorobanCredentials::Address(c) => ("address", Some(&c.address)),
        SorobanCredentials::AddressV2(c) => ("address_v2", Some(&c.address)),
        SorobanCredentials::AddressWithDelegates(c) => (
            "address_with_delegates",
            Some(&c.address_credentials.address),
        ),
    };
    let mut out = json!({
        "credentials": credentials,
        "root_function": authorized_function_json(&entry.root_invocation.function),
        "sub_invocations": entry.root_invocation.sub_invocations.len(),
        "entry_xdr": base64(&encode(entry, "SorobanAuthorizationEntry")?),
    });
    if let Some(address) = address {
        out["address"] = json!(address.to_string());
    }
    Ok(out)
}

fn event_json(event: &ContractEvent) -> Result<Value, LaneError> {
    let ContractEventBody::V0(body) = &event.body;
    Ok(json!({
        "type": event.type_.name().to_lowercase(),
        "contract_id": event.contract_id.as_ref().map(contract_strkey),
        "topics": body.topics.iter().map(scval_json).collect::<Result<Vec<_>, _>>()?,
        "data": scval_json(&body.data)?,
        "event_xdr": base64(&encode(event, "ContractEvent")?),
    }))
}

/// What the transaction did on chain, from its meta: the return value and
/// the contract events, for comparing a replay against (#636). Meta v3 keeps
/// both in `soroban_meta`; v4 (protocol 23) moves events onto each operation.
fn meta_json(meta: &TransactionMeta) -> Result<Value, LaneError> {
    let (return_value, events): (Option<&ScVal>, Vec<&ContractEvent>) = match meta {
        TransactionMeta::V3(v3) => match &v3.soroban_meta {
            Some(soroban) => (Some(&soroban.return_value), soroban.events.iter().collect()),
            None => (None, Vec::new()),
        },
        TransactionMeta::V4(v4) => (
            v4.soroban_meta
                .as_ref()
                .and_then(|soroban| soroban.return_value.as_ref()),
            v4.operations
                .iter()
                .flat_map(|op| op.events.iter())
                .collect(),
        ),
        // Before meta v3 there were no Soroban transactions to replay.
        TransactionMeta::V0(_) | TransactionMeta::V1(_) | TransactionMeta::V2(_) => {
            (None, Vec::new())
        }
    };
    Ok(json!({
        "meta_version": meta.discriminant(),
        "return_value": return_value.map(scval_item).transpose()?,
        "events": events.into_iter().map(event_json).collect::<Result<Vec<_>, _>>()?,
    }))
}

/// XDR fixtures for tests outside `lanes/`, which may not name a versioned type.
#[cfg(test)]
pub mod fixtures {
    use super::*;
    use soroban_env_host::xdr::{ContractDataEntry, ExtensionPoint, LedgerEntryExt};

    fn contract() -> ScAddress {
        ScAddress::Contract(Hash([7u8; 32]).into())
    }

    /// A distinct persistent contract-data `LedgerKey` per `n`.
    pub fn data_key_xdr(n: u32) -> Vec<u8> {
        LedgerKey::ContractData(LedgerKeyContractData {
            contract: contract(),
            key: ScVal::U32(n),
            durability: ContractDataDurability::Persistent,
        })
        .to_xdr(Limits::none())
        .unwrap()
    }

    /// The contract-data `LedgerEntry` for key `n` holding `v`.
    pub fn data_entry_xdr(n: u32, v: u32) -> Vec<u8> {
        LedgerEntry {
            last_modified_ledger_seq: 0,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract: contract(),
                key: ScVal::U32(n),
                durability: ContractDataDurability::Persistent,
                val: ScVal::U32(v),
            }),
            ext: LedgerEntryExt::V0,
        }
        .to_xdr(Limits::none())
        .unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_env_host::xdr::{
        ContractDataEntry, ExtensionPoint, FeeBumpTransaction, FeeBumpTransactionEnvelope,
        FeeBumpTransactionExt, Int128Parts, InvokeContractArgs, InvokeHostFunctionOp,
        LedgerEntryExt, Memo, Operation, Preconditions, PublicKey, ScContractInstance,
        ScSpecFunctionV0, ScSymbol, SequenceNumber, StringM, Transaction, TransactionExt,
        TransactionV1Envelope, UInt128Parts, Uint256,
    };
    use std::collections::HashMap;

    /// A stored entry's XDR and its `live_until` ledger.
    type StoredEntry = (Rc<[u8]>, Option<u32>);

    /// An in-memory byte ledger, standing in for the layered store.
    #[derive(Default)]
    struct Ledger(HashMap<Vec<u8>, StoredEntry>);

    impl ByteSnapshotSource for Ledger {
        fn get(&self, key_xdr: &[u8]) -> crate::lanes::SourceResult {
            Ok(self.0.get(key_xdr).cloned())
        }
    }

    fn instance_entry(contract_id: [u8; 32], wasm: [u8; 32]) -> LedgerEntry {
        LedgerEntry {
            last_modified_ledger_seq: 0,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract: ScAddress::Contract(Hash(contract_id).into()),
                key: ScVal::LedgerKeyContractInstance,
                durability: ContractDataDurability::Persistent,
                val: ScVal::ContractInstance(ScContractInstance {
                    executable: ContractExecutable::Wasm(Hash(wasm)),
                    storage: None,
                }),
            }),
            ext: LedgerEntryExt::V0,
        }
    }

    fn request(host_function_xdr: Vec<u8>) -> SimulateBytes {
        SimulateBytes {
            network_passphrase: "Test SDF Network ; September 2015".to_string(),
            sequence: 100,
            timestamp: 1_700_000_000,
            base_reserve: 5_000_000,
            host_function_xdr,
            source_account_xdr: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([1; 32])))
                .to_xdr(Limits::none())
                .unwrap(),
            prng_seed: [0; 32],
            enable_diagnostics: false,
            budget: None,
            auth: AuthMode::Record,
            rpc_adjustment: false,
        }
    }

    fn invoke_xdr() -> Vec<u8> {
        HostFunction::InvokeContract(InvokeContractArgs {
            contract_address: ScAddress::Contract(Hash([9; 32]).into()),
            function_name: ScSymbol("hello".try_into().unwrap()),
            args: Default::default(),
        })
        .to_xdr(Limits::none())
        .unwrap()
    }

    #[test]
    fn key_and_entry_checks_accept_valid_xdr_and_name_the_type_otherwise() {
        assert!(LANE.check_ledger_key(&fixtures::data_key_xdr(1)).is_ok());
        assert!(LANE
            .check_ledger_entry(&fixtures::data_entry_xdr(1, 2))
            .is_ok());
        assert_eq!(
            LANE.check_ledger_key(b"junk"),
            Err(LaneError::InvalidXdr {
                what: "LedgerKey",
                protocol: LEDGER_PROTOCOL
            })
        );
        // An entry is not a key.
        assert!(LANE
            .check_ledger_key(&fixtures::data_entry_xdr(1, 2))
            .is_err());
    }

    #[test]
    fn the_snapshot_adapter_decodes_bytes_and_passes_expiry_through() {
        let mut ledger = Ledger::default();
        ledger.0.insert(
            fixtures::data_key_xdr(1),
            (fixtures::data_entry_xdr(1, 42).into(), Some(500)),
        );
        let snapshot = BytesSnapshot(Rc::new(ledger));

        let key = Rc::new(LedgerKey::from_xdr(fixtures::data_key_xdr(1), Limits::none()).unwrap());
        let (entry, live_until) = snapshot.get(&key).unwrap().unwrap();
        assert_eq!(live_until, Some(500));
        let LedgerEntryData::ContractData(data) = &entry.data else {
            panic!("expected contract data");
        };
        assert_eq!(data.val, ScVal::U32(42));

        let missing =
            Rc::new(LedgerKey::from_xdr(fixtures::data_key_xdr(2), Limits::none()).unwrap());
        assert!(snapshot.get(&missing).unwrap().is_none());
    }

    #[test]
    fn simulate_rejects_bytes_that_are_not_a_host_function() {
        let err = LANE
            .simulate(&request(b"junk".to_vec()), Rc::new(Ledger::default()))
            .unwrap_err();
        assert_eq!(
            err,
            LaneError::InvalidXdr {
                what: "HostFunction",
                protocol: LEDGER_PROTOCOL
            }
        );
    }

    #[test]
    fn simulate_needs_the_network_config_entries_from_the_fork() {
        // A well-formed call against a ledger with no ConfigSetting entries:
        // the lane reads the ledger through the byte source and says what is
        // missing instead of guessing fees and limits.
        let err = LANE
            .simulate(&request(invoke_xdr()), Rc::new(Ledger::default()))
            .unwrap_err();
        assert!(matches!(err, LaneError::NetworkConfig(_)), "{err:?}");
    }

    #[test]
    fn swap_points_the_instance_at_the_new_executable() {
        let entry = instance_entry([3; 32], [1; 32])
            .to_xdr(Limits::none())
            .unwrap();

        let swapped = LANE.swap(&entry, [2; 32]).unwrap();

        assert_eq!(swapped.previous_wasm_hash, Some([1; 32]));
        let after = LedgerEntry::from_xdr(swapped.entry_xdr, Limits::none()).unwrap();
        assert_eq!(after, instance_entry([3; 32], [2; 32]));
    }

    #[test]
    fn swap_refuses_anything_but_a_wasm_contract_instance() {
        assert_eq!(
            LANE.swap(&fixtures::data_entry_xdr(1, 1), [2; 32]),
            Err(LaneError::NotAContractInstance)
        );
        assert!(matches!(
            LANE.swap(b"junk", [2; 32]),
            Err(LaneError::InvalidXdr { .. })
        ));
    }

    #[test]
    fn the_instance_key_matches_the_instance_entry() {
        let entry = instance_entry([5; 32], [1; 32]);
        assert_eq!(
            LANE.contract_instance_key([5; 32]),
            entry.to_key().to_xdr(Limits::none()).unwrap()
        );
    }

    fn leb(mut n: usize) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let byte = (n & 0x7f) as u8;
            n >>= 7;
            if n == 0 {
                out.push(byte);
                return out;
            }
            out.push(byte | 0x80);
        }
    }

    /// A minimal module: header plus one custom section per `(name, payload)`.
    fn wasm_with(sections: &[(&str, Vec<u8>)]) -> Vec<u8> {
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        for (name, payload) in sections {
            let mut body = leb(name.len());
            body.extend_from_slice(name.as_bytes());
            body.extend_from_slice(payload);
            wasm.push(0);
            wasm.extend(leb(body.len()));
            wasm.extend(body);
        }
        wasm
    }

    fn function_spec(name: &str) -> ScSpecEntry {
        ScSpecEntry::FunctionV0(ScSpecFunctionV0 {
            doc: StringM::default(),
            name: ScSymbol(name.try_into().unwrap()),
            inputs: Default::default(),
            outputs: Default::default(),
        })
    }

    #[test]
    fn spec_entries_come_out_of_the_contractspecv0_section_in_order() {
        let mut payload = function_spec("hello").to_xdr(Limits::none()).unwrap();
        payload.extend(function_spec("world").to_xdr(Limits::none()).unwrap());
        let wasm = wasm_with(&[("other", vec![1, 2, 3]), (SPEC_SECTION, payload)]);

        let entries = LANE.spec_entries(&wasm).unwrap();

        let names: Vec<String> = entries
            .iter()
            .map(
                |bytes| match ScSpecEntry::from_xdr(bytes, Limits::none()).unwrap() {
                    ScSpecEntry::FunctionV0(f) => f.name.0.to_utf8_string_lossy(),
                    other => panic!("unexpected {other:?}"),
                },
            )
            .collect();
        assert_eq!(names, ["hello", "world"]);
    }

    #[test]
    fn a_module_without_a_spec_has_no_entries_and_junk_is_rejected() {
        assert!(LANE.spec_entries(&wasm_with(&[])).unwrap().is_empty());
        assert!(matches!(
            LANE.spec_entries(b"not wasm"),
            Err(LaneError::InvalidWasm(_))
        ));
        assert!(matches!(
            LANE.spec_entries(&wasm_with(&[(SPEC_SECTION, vec![0xff; 3])])),
            Err(LaneError::InvalidWasm(_))
        ));
    }

    // ─── XDR helpers (#532) ────────────────────────────────────────────────────

    fn name(text: &str) -> Vec<u8> {
        let mut out = leb(text.len());
        out.extend_from_slice(text.as_bytes());
        out
    }

    #[test]
    fn imports_keep_functions_and_skip_tables_memories_and_globals() {
        let mut payload = leb(4);
        // memory with min 1, max 2
        payload.extend(name("env"));
        payload.extend(name("mem"));
        payload.extend([2, 1, 1, 2]);
        // funcref table with min 0 and no max
        payload.extend(name("env"));
        payload.extend(name("tab"));
        payload.extend([1, 0x70, 0, 0]);
        // immutable i32 global
        payload.extend(name("env"));
        payload.extend(name("g"));
        payload.extend([3, 0x7f, 0]);
        // a host function, type 0
        payload.extend(name("x"));
        payload.extend(name("_"));
        payload.extend([0, 0]);

        assert_eq!(
            read_imports(&payload).unwrap(),
            [("x".to_string(), "_".to_string())]
        );
        assert!(matches!(
            read_imports(&[1, 1, b'a', 1, b'b', 9]),
            Err(LaneError::InvalidWasm(_))
        ));
    }

    #[test]
    fn a_module_without_env_meta_has_no_interface_version() {
        let inspection = LANE.inspect_wasm(&wasm_with(&[("other", vec![])])).unwrap();
        assert_eq!(inspection.custom_sections, ["other"]);
        assert_eq!(inspection.interface_version, None);
        assert!(inspection.exports.is_empty() && inspection.imports.is_empty());
    }

    fn transaction(body: OperationBody) -> Transaction {
        Transaction {
            source_account: MuxedAccount::Ed25519(Uint256([1; 32])),
            fee: 100,
            seq_num: SequenceNumber(1),
            cond: Preconditions::None,
            memo: Memo::None,
            operations: vec![Operation {
                source_account: None,
                body,
            }]
            .try_into()
            .unwrap(),
            ext: TransactionExt::V0,
        }
    }

    fn invoke_body() -> OperationBody {
        OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::from_xdr(invoke_xdr(), Limits::none()).unwrap(),
            auth: Default::default(),
        })
    }

    #[test]
    fn a_fee_bump_describes_its_inner_transaction() {
        let envelope = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
            tx: FeeBumpTransaction {
                fee_source: MuxedAccount::Ed25519(Uint256([2; 32])),
                fee: 200,
                inner_tx: FeeBumpTransactionInnerTx::Tx(TransactionV1Envelope {
                    tx: transaction(invoke_body()),
                    signatures: Default::default(),
                }),
                ext: FeeBumpTransactionExt::V0,
            },
            signatures: Default::default(),
        });

        let decoded = LANE
            .decode_transaction(&envelope.to_xdr(Limits::none()).unwrap(), None)
            .unwrap();

        assert_eq!(decoded["fee_bump"], true);
        let inner = MuxedAccount::Ed25519(Uint256([1; 32])).to_string();
        assert_eq!(decoded["source_account"], inner.as_str());
        assert_eq!(decoded["host_function"]["function"], "hello");
        assert_eq!(decoded["host_function"]["replayable"], true);
    }

    #[test]
    fn a_classic_transaction_is_not_replayable() {
        let envelope = TransactionEnvelope::Tx(TransactionV1Envelope {
            tx: transaction(OperationBody::Inflation),
            signatures: Default::default(),
        });

        let decoded = LANE
            .decode_transaction(&envelope.to_xdr(Limits::none()).unwrap(), None)
            .unwrap();

        assert_eq!(decoded["host_function"]["kind"], Value::Null);
        assert_eq!(decoded["host_function"]["replayable"], false);
        assert!(decoded["host_function"]["reason"].is_string());
        assert_eq!(decoded["auth"], json!([]));
    }

    #[test]
    fn wide_integers_render_as_exact_decimal_strings() {
        let minus_one = ScVal::I128(Int128Parts {
            hi: -1,
            lo: u64::MAX,
        });
        assert_eq!(scval_json(&minus_one).unwrap()["value"], "-1");
        let max = ScVal::U128(UInt128Parts {
            hi: u64::MAX,
            lo: u64::MAX,
        });
        assert_eq!(scval_json(&max).unwrap()["value"], u128::MAX.to_string());
    }

    #[test]
    fn an_unknown_setting_name_is_refused() {
        assert!(matches!(
            LANE.ledger_keys(&KeyRequest::ConfigSetting {
                setting: "NoSuchSetting".into()
            }),
            Err(LaneError::InvalidInput { .. })
        ));
    }

    #[test]
    fn an_external_ref_instance_names_the_entry_holding_its_wasm_hash() {
        use soroban_env_host::xdr::{ContractExecutableExternalRef, ScBytes, ScString};
        let owner = ScAddress::Contract(ContractId(Hash([9; 32])));
        let tag = ScString("v2".try_into().unwrap());
        let instance = LedgerEntry {
            last_modified_ledger_seq: 1,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract: ScAddress::Contract(ContractId(Hash([1; 32]))),
                key: ScVal::LedgerKeyContractInstance,
                durability: ContractDataDurability::Persistent,
                val: ScVal::ContractInstance(ScContractInstance {
                    executable: ContractExecutable::ExternalRef(ContractExecutableExternalRef {
                        executable_owner: owner.clone(),
                        tag: tag.clone(),
                    }),
                    storage: None,
                }),
            }),
            ext: LedgerEntryExt::V0,
        };
        let info = LANE
            .instance_info(&instance.to_xdr(Limits::none()).unwrap())
            .unwrap();
        assert_eq!(info.executable, "external_ref");
        assert_eq!(info.wasm_hash, None);
        let external = info.external_ref.unwrap();
        assert_eq!(external.tag, "v2");
        let key: LedgerKey = LedgerKey::from_xdr(&external.key_xdr, Limits::none()).unwrap();
        let LedgerKey::ContractData(data) = key else {
            panic!("{key:?}")
        };
        assert_eq!(data.contract, owner);
        assert_eq!(data.key, ScVal::ExecutableTag(tag));

        let reference = LedgerEntry {
            last_modified_ledger_seq: 1,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract: owner,
                key: data.key,
                durability: ContractDataDurability::Persistent,
                val: ScVal::Bytes(ScBytes(vec![7; 32].try_into().unwrap())),
            }),
            ext: LedgerEntryExt::V0,
        };
        assert_eq!(
            LANE.external_ref_wasm_hash(&reference.to_xdr(Limits::none()).unwrap())
                .unwrap(),
            [7; 32]
        );
    }

    fn read_fixture(path: &str) -> Vec<u8> {
        let path = format!("{}/../../{path}", env!("CARGO_MANIFEST_DIR"));
        std::fs::read(&path).unwrap_or_else(|e| panic!("{path}: {e}"))
    }

    #[test]
    fn the_registry_cannot_upgrade_itself_and_counter_v1_can() {
        let registry = read_fixture("packages/spec/fixtures/identity-registry.wasm");
        assert_eq!(LANE.inspect_wasm(&registry).unwrap().upgradeable, "none");
        let counter = read_fixture("sandbox/fixtures/wasm/counter_v1.wasm");
        assert_eq!(LANE.inspect_wasm(&counter).unwrap().upgradeable, "wasm");
    }

    /// The `key_expression` describe_entry gives a storage key reads back
    /// through `storage_override`, with the same spec, to the same
    /// `LedgerKey` (#933): a case the spec declares takes JSON arguments,
    /// any other key typed ones.
    #[test]
    fn a_key_expression_round_trips_through_storage_override() {
        let zoo = read_fixture("packages/spec/fixtures/types_zoo.wasm");
        let registry = read_fixture("packages/spec/fixtures/identity-registry.wasm");
        let contract = ScAddress::Contract(ContractId(Hash([9; 32])));
        let contract_id = contract.to_string();
        let wallet = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
        let vec = |items: Vec<ScVal>| ScVal::Vec(Some(items.try_into().unwrap()));
        let string = |s: &str| ScVal::String(soroban_env_host::xdr::ScString(s.try_into().unwrap()));
        let address = ScVal::Address(ScAddress::from_str(wallet).unwrap());
        let data_entry = |key: ScVal| {
            encode(
                &LedgerEntry {
                    last_modified_ledger_seq: 1,
                    data: LedgerEntryData::ContractData(ContractDataEntry {
                        ext: ExtensionPoint::V0,
                        contract: contract.clone(),
                        key,
                        durability: ContractDataDurability::Persistent,
                        val: ScVal::U32(1),
                    }),
                    ext: LedgerEntryExt::V0,
                },
                "LedgerEntry",
            )
            .unwrap()
        };
        let (handle, by_address, strkey_string) = (
            format!("Handle(address:\"{wallet}\")"),
            format!("address:\"{wallet}\""),
            format!("string:\"{wallet}\""),
        );
        let cases: Vec<(Option<&[u8]>, ScVal, &str)> = vec![
            // types_zoo declares `Shape { Point(u32, u32), Empty }`.
            (Some(&zoo), vec(vec![sym("Point"), ScVal::U32(5), ScVal::U32(9)]), "Point(5, 9)"),
            (Some(&zoo), vec(vec![sym("Empty")]), "Empty"),
            (None, vec(vec![sym("Point"), ScVal::U32(5), ScVal::U32(9)]), "Point(u32:5, u32:9)"),
            // The registry's DataKey is not in its spec.
            (Some(&registry), vec(vec![sym("Owner"), string("alice")]), "Owner(\"alice\")"),
            (Some(&registry), vec(vec![sym("Handle"), address.clone()]), &handle),
            (Some(&registry), vec(vec![sym("Admin")]), "Admin"),
            (Some(&registry), sym("Count"), "symbol:\"Count\""),
            (Some(&registry), address.clone(), &by_address),
            (Some(&registry), string(wallet), &strkey_string),
            (Some(&registry), ScVal::U64(7), "u64:\"7\""),
        ];
        for (wasm, key, expected) in cases {
            let entry = data_entry(key);
            let described = LANE.describe_entry(&entry, wasm).unwrap();
            let expr = described["key_expression"].as_str().unwrap_or_else(|| panic!("no expression: {described}"));
            assert_eq!(expr, expected);
            let write = LANE
                .override_storage(&StorageOverride {
                    wasm,
                    contract_id: &contract_id,
                    durability: Durability::Persistent,
                    key: expr,
                    value: Some("u32:1"),
                    instance_entry: None,
                })
                .unwrap_or_else(|e| panic!("{expr}: {e}"));
            assert_eq!(write.key_xdr, LANE.entry_key(&entry).unwrap(), "{expr}");
        }
        // A map key has no expression.
        let map = ScVal::Map(Some(soroban_env_host::xdr::ScMap(Default::default())));
        assert_eq!(LANE.describe_entry(&data_entry(map), None).unwrap()["key_expression"], Value::Null);
    }

    /// `entries_describe` reads each contract's keys with the spec of the
    /// code its instance runs, when the batch holds both (#933).
    #[test]
    fn entries_describe_writes_keys_against_the_contracts_spec() {
        let zoo = read_fixture("packages/spec/fixtures/types_zoo.wasm");
        let contract = ScAddress::Contract(ContractId(Hash([9; 32])));
        let point = ScVal::Vec(Some(
            vec![sym("Point"), ScVal::U32(5), ScVal::U32(9)].try_into().unwrap(),
        ));
        let data = |d: LedgerEntryData| BASE64.encode(encode(&d, "LedgerEntryData").unwrap());
        let instance = data(LedgerEntryData::ContractData(ContractDataEntry {
            ext: ExtensionPoint::V0,
            contract: contract.clone(),
            key: ScVal::LedgerKeyContractInstance,
            durability: ContractDataDurability::Persistent,
            val: ScVal::ContractInstance(ScContractInstance {
                executable: ContractExecutable::Wasm(Hash(Sha256::digest(&zoo).into())),
                storage: Some(
                    soroban_env_host::xdr::ScMap::sorted_from(vec![soroban_env_host::xdr::ScMapEntry {
                        key: point.clone(),
                        val: ScVal::U32(1),
                    }])
                    .unwrap(),
                ),
            }),
        }));
        let code = data(LedgerEntryData::ContractCode(ContractCodeEntry {
            ext: ContractCodeEntryExt::V0,
            hash: Hash(Sha256::digest(&zoo).into()),
            code: zoo.clone().try_into().unwrap(),
        }));
        let stored = data(LedgerEntryData::ContractData(ContractDataEntry {
            ext: ExtensionPoint::V0,
            contract,
            key: point,
            durability: ContractDataDurability::Persistent,
            val: ScVal::U32(1),
        }));
        let request = |entries: Vec<&String>| {
            let entries: Vec<Value> = entries
                .into_iter()
                .map(|d| json!({ "data_xdr": d, "last_modified_ledger_seq": 1 }))
                .collect();
            match json!({ "entries": entries, "ledger_protocol": LEDGER_PROTOCOL }) {
                Value::Object(map) => crate::xdr_helpers::entries_describe(&None, &json!("1"), &map),
                _ => unreachable!(),
            }
        };
        let reply = request(vec![&instance, &code, &stored]);
        assert_eq!(reply["entries"][0]["storage"][0]["key_expression"], "Point(5, 9)");
        assert_eq!(reply["entries"][2]["key_expression"], "Point(5, 9)");
        // Without the code, the key is written without a spec.
        let reply = request(vec![&stored]);
        assert_eq!(reply["entries"][0]["key_expression"], "Point(u32:5, u32:9)");
    }

    #[test]
    fn an_executable_ref_update_import_is_reported_as_such() {
        let imports = |pairs: &[(&str, &str)]| -> Vec<(String, String)> {
            pairs.iter().map(|(m, n)| (m.to_string(), n.to_string())).collect()
        };
        assert_eq!(upgradeability(&imports(&[("l", "j"), ("x", "1")])), "executable-ref");
        assert_eq!(upgradeability(&imports(&[("l", "j"), ("l", "6")])), "wasm");
        assert_eq!(upgradeability(&imports(&[("l", "7")])), "none");
    }

    fn diagnostic(emitter: Option<u8>, topics: Vec<ScVal>, data: ScVal) -> Vec<u8> {
        let event = DiagnosticEvent {
            in_successful_contract_call: true,
            event: ContractEvent {
                ext: ExtensionPoint::V0,
                contract_id: emitter.map(|n| ContractId(Hash([n; 32]))),
                type_: soroban_env_host::xdr::ContractEventType::Diagnostic,
                body: ContractEventBody::V0(soroban_env_host::xdr::ContractEventV0 {
                    topics: topics.try_into().unwrap(),
                    data,
                }),
            },
        };
        encode(&event, "DiagnosticEvent").unwrap()
    }

    fn sym(s: &str) -> ScVal {
        ScVal::Symbol(ScSymbol(s.try_into().unwrap()))
    }

    fn fn_call(caller: Option<u8>, callee: u8, function: &str, data: ScVal) -> Vec<u8> {
        let id = ScVal::Bytes(vec![callee; 32].try_into().unwrap());
        diagnostic(caller, vec![sym("fn_call"), id, sym(function)], data)
    }

    fn fn_return(callee: u8, function: &str, value: ScVal) -> Vec<u8> {
        diagnostic(Some(callee), vec![sym("fn_return"), sym(function)], value)
    }

    #[test]
    fn a_stellar_asset_contract_names_its_asset() {
        let sym = |s: &str| ScVal::Symbol(ScSymbol(s.try_into().unwrap()));
        let string = |s: &str| ScVal::String(soroban_env_host::xdr::ScString(s.try_into().unwrap()));
        let instance = |storage: Option<Vec<(ScVal, ScVal)>>, executable| {
            let entry = LedgerEntry {
                last_modified_ledger_seq: 1,
                data: LedgerEntryData::ContractData(ContractDataEntry {
                    ext: ExtensionPoint::V0,
                    contract: ScAddress::Contract(ContractId(Hash([9; 32]))),
                    key: ScVal::LedgerKeyContractInstance,
                    durability: ContractDataDurability::Persistent,
                    val: ScVal::ContractInstance(ScContractInstance {
                        executable,
                        storage: storage.map(|items| {
                            items
                                .into_iter()
                                .map(|(key, val)| soroban_env_host::xdr::ScMapEntry { key, val })
                                .collect::<Vec<_>>()
                                .try_into()
                                .unwrap()
                        }),
                    }),
                }),
                ext: LedgerEntryExt::V0,
            };
            LANE.instance_info(&encode(&entry, "LedgerEntry").unwrap()).unwrap()
        };
        let metadata = |name: &str| {
            ScVal::Map(Some(
                vec![
                    soroban_env_host::xdr::ScMapEntry { key: sym("decimal"), val: ScVal::U32(7) },
                    soroban_env_host::xdr::ScMapEntry { key: sym("name"), val: string(name) },
                    soroban_env_host::xdr::ScMapEntry { key: sym("symbol"), val: string("USDC") },
                ]
                .try_into()
                .unwrap(),
            ))
        };
        let usdc = "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
        let sac = instance(Some(vec![(sym("METADATA"), metadata(usdc))]), ContractExecutable::StellarAsset);
        assert_eq!((sac.executable, sac.asset.as_deref()), ("stellar_asset", Some(usdc)));
        let bare = instance(None, ContractExecutable::StellarAsset);
        assert_eq!(bare.asset, None, "no METADATA, no asset: never a guess");
        let wasm = instance(Some(vec![(sym("METADATA"), metadata(usdc))]), ContractExecutable::Wasm(Hash([1; 32])));
        assert_eq!(wasm.asset, None, "only a SAC's METADATA names an asset");

        let key = LedgerKey::ContractData(LedgerKeyContractData {
            contract: ScAddress::Contract(ContractId(Hash([9; 32]))),
            key: ScVal::LedgerKeyContractInstance,
            durability: ContractDataDurability::Persistent,
        });
        let owner = LANE.instance_owner(&encode(&key, "LedgerKey").unwrap());
        assert_eq!(owner, Some(contract_strkey(&ContractId(Hash([9; 32])))));
        let data = LedgerKey::ContractData(LedgerKeyContractData {
            contract: ScAddress::Contract(ContractId(Hash([9; 32]))),
            key: sym("count"),
            durability: ContractDataDurability::Persistent,
        });
        assert_eq!(LANE.instance_owner(&encode(&data, "LedgerKey").unwrap()), None);
    }

    #[test]
    fn the_call_tree_closes_a_failed_call_when_its_caller_moves_on() {
        let failed = ScVal::Error(ScError::Contract(7));
        let events = vec![
            fn_call(None, 1, "run", ScVal::U32(1)),
            fn_call(Some(1), 2, "risky", ScVal::Vec(Some(vec![ScVal::U32(2), ScVal::U32(3)].try_into().unwrap()))),
            diagnostic(Some(2), vec![sym("error"), failed], ScVal::Void),
            // `run` caught that and calls again: `risky` is over.
            fn_call(Some(1), 3, "add", ScVal::Void),
            fn_return(3, "add", ScVal::U32(5)),
            diagnostic(Some(1), vec![sym("log")], ScVal::Void),
            fn_return(1, "run", ScVal::U32(5)),
        ];
        let calls = trace_calls(&events);
        assert_eq!(calls.len(), 3, "{calls:?}");
        let id = |n: u8| contract_strkey(&ContractId(Hash([n; 32])));
        assert_eq!((calls[0].contract.clone(), calls[0].parent, calls[0].depth), (id(1), None, 0));
        assert_eq!(calls[0].result_xdr, Some(encode(&ScVal::U32(5), "ScVal").unwrap()));
        assert_eq!((calls[1].parent, calls[1].depth), (Some(0), 1));
        assert_eq!(calls[1].items_xdr.as_ref().map(Vec::len), Some(2));
        assert_eq!(calls[1].result_xdr, None);
        assert_eq!(calls[1].error.as_deref(), Some("Error(Contract, #7)"));
        assert_eq!((calls[2].contract.clone(), calls[2].parent, calls[2].depth), (id(3), Some(0), 1));
        assert_eq!(calls[2].error, None);

        // A run that fails at the root leaves every open frame failed.
        let calls = trace_calls(&events[..3]);
        assert!(calls.iter().all(|c| c.error.is_some()), "{calls:?}");
        assert_eq!(calls[0].error.as_deref(), Some("the call did not return"));
    }

    /// #566's measurement: the share of a registry-sized `simulate` that is
    /// parsing and instantiating the module, which recording mode redoes on
    /// every call because `invoke_host_function_in_recording_mode` takes no
    /// `ModuleCache`. Timing, so not part of the suite:
    /// `cargo test --release --features lane-p28 module_parse_share -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn module_parse_share() {
        use std::time::{Duration, Instant};
        const RUNS: u32 = 200;
        let dir = env!("CARGO_MANIFEST_DIR");
        let wasm = std::fs::read(format!("{dir}/../../packages/spec/fixtures/identity-registry.wasm")).unwrap();
        let config: Value = serde_json::from_str(
            &std::fs::read_to_string(format!("{dir}/tests/fixtures/network-config-entries.json")).unwrap(),
        )
        .unwrap();
        let mut ledger = Ledger::default();
        for e in config["payload"]["entries"].as_array().unwrap() {
            let entry = LedgerEntry {
                last_modified_ledger_seq: e["lastModifiedLedgerSeq"].as_u64().unwrap() as u32,
                data: LedgerEntryData::from_xdr_base64(e["xdr"].as_str().unwrap(), Limits::none()).unwrap(),
                ext: LedgerEntryExt::V0,
            };
            let key = BASE64.decode(e["key"].as_str().unwrap()).unwrap();
            ledger.0.insert(key, (encode(&entry, "LedgerEntry").unwrap().into(), None));
        }
        let installed = LANE.install(&wasm, None).unwrap();
        for (key, entry) in installed.entries {
            ledger.0.insert(key, (entry.into(), Some(u32::MAX)));
        }
        let ledger: Rc<dyn ByteSnapshotSource> = Rc::new(ledger);
        let host_fn = HostFunction::InvokeContract(InvokeContractArgs {
            contract_address: ScAddress::from_str(&installed.contract_id).unwrap(),
            function_name: ScSymbol("count".try_into().unwrap()),
            args: Default::default(),
        })
        .to_xdr(Limits::none())
        .unwrap();
        let req = request(host_fn);

        let mut simulate = Duration::ZERO;
        let mut parse = Duration::ZERO;
        for _ in 0..RUNS {
            let start = Instant::now();
            let out = LANE.simulate(&req, ledger.clone()).unwrap();
            simulate += start.elapsed();
            assert!(out.return_value.is_ok());

            // What every recording-mode call pays for this contract: a VM
            // built from the bytes (engine, linker, parse, instantiate).
            let host = soroban_env_host::Host::default();
            host.set_ledger_info(LedgerInfo { protocol_version: LEDGER_PROTOCOL, ..LedgerInfo::default() })
                .unwrap();
            let start = Instant::now();
            soroban_env_host::Vm::new(&host, ContractId(Hash(installed.wasm_hash)), &wasm).unwrap();
            parse += start.elapsed();
        }
        println!(
            "p{LEDGER_PROTOCOL} registry ({} bytes) count: simulate {:?}/call, VM parse+instantiate {:?}/call, share {:.1}%",
            wasm.len(),
            simulate / RUNS,
            parse / RUNS,
            100.0 * parse.as_secs_f64() / simulate.as_secs_f64()
        );
    }
}
