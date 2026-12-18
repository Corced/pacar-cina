// db.test.js - SQLite token store, backed by the built-in node:sqlite.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TokenStore = require('./db');

test('TokenStore insert / getNext / remove round-trip', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenstore-'));
  const testDb = path.join(dir, 'tokens.sqlite');

  const store = new TokenStore(testDb);
  assert.ok(store.db, 'store must open the database');
  assert.equal(store.count(), 0);

  const tokens = [
    'U0dfV0VC#token_1_long_enough_to_be_valid_token',
    'U0dfV0VC#token_2_long_enough_to_be_valid_token',
  ];
  store.insertBatch(tokens);
  assert.equal(store.count(), 2);

  // Duplicates are ignored, blank entries skipped.
  store.insertBatch([tokens[0], '', '   ', null]);
  assert.equal(store.count(), 2);

  const t1 = store.getNext();
  assert.equal(t1, tokens[0]);
  store.remove(t1);
  assert.equal(store.count(), 1);

  const t2 = store.getNext();
  assert.equal(t2, tokens[1]);
  store.remove(t2);
  assert.equal(store.count(), 0);
  assert.equal(store.getNext(), null);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('TokenStore survives a reopen (data is on disk)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenstore-'));
  const testDb = path.join(dir, 'tokens.sqlite');

  const first = new TokenStore(testDb);
  first.insertBatch(['U0dfV0VC#persisted_token_value']);
  first.close();

  const second = new TokenStore(testDb);
  assert.equal(second.count(), 1);
  assert.equal(second.getNext(), 'U0dfV0VC#persisted_token_value');
  second.close();

  fs.rmSync(dir, { recursive: true, force: true });
});
