import test from 'node:test';
import assert from 'node:assert/strict';
import { xdr } from '@stellar/stellar-sdk';

// `headerXdr` of a testnet `getLatestLedger` response under protocol 30.
// `rpc.Server.getLatestLedger` decodes it, so an SDK that cannot read it fails
// handle discovery on /handles and the indexer's event workers.
const PROTOCOL_30_LEDGER_HEADER =
  'AAAAHjtAqVG+6SzW4XM+bV6cWVY4SJAvIEieFL14CTS685OA9uEOxFqgNlweER/3+fPni086shBm0DncCVs1huaEPxMAAAAAaxq9EgAAAAAAAAADAAABomBykiEAAAAA1XJp2WJQ90ltB5vi6DUSNu//6NOcLga/q7FCHxf8ZxwAAABAZ/Gf3f9++y93pOZMilcTT5kPxgLcEbzmXNRt84wv5tCGKe6ItXD7Je/8jhSYljzejTxpQd1N3hPdoMvDFhkGAg9rxaLvS9YPdaX1LaXdcLZQx9FX+FxjrljPMKDxiUzMSuKuXrn8y755BtnxsTx/sc6l9mRudzpvvE/yEnegWogAXkVwDeC2s6dkAAAAAC6QWeI8gwAAAAAAAAAAABHRWQAAAGQATEtAAAAAyJtI0WWikksUdw95uEuf8rQ0INnl2PZMFhiIxBgpAwexW+jlUAxsfuERoNvCijv/gbDerD0wqMYpY+FlxTBh/UXGjl0AowO5OvQk9c17eqSxE+pUO6LxMRV4ytTQ3K6XP9agLr30gwHyZqrZeJzjR4hxJnYj1fqpC48clitFun9VAAAAAA==';

test('the Stellar SDK decodes a protocol 30 ledger header', () => {
  const header = xdr.LedgerHeader.fromXDR(PROTOCOL_30_LEDGER_HEADER, 'base64');
  assert.equal(header.ledgerVersion(), 30);
});
