// worker.test.js - Token replenishment supervisor. The browser collector is
// replaced with a stand-in: these tests pin the scheduling/trigger logic, not
// a Chromium launch.
const test = require('node:test');
const assert = require('node:assert/strict');
const TokenWorker = require('./worker');

function fakeStore(initial) {
  let count = initial;
  return {
    count: () => count,
    add: (n) => (count += n),
  };
}

test('constructor initialises state without starting', () => {
  const w = new TokenWorker(fakeStore(0), { tokenTarget: 10, tokenLowWater: 5, tokenBatch: 2 });
  assert.equal(w.running, false);
  assert.equal(w.isCollecting, false);
  assert.equal(w.timer, null);
  assert.equal(w.collect, null);
});

test('triggerBatch calls the collector once and records the new count', async () => {
  const store = fakeStore(3);
  const config = { tokenTarget: 10, tokenLowWater: 5, tokenBatch: 4, dbPath: '/tmp/x.sqlite' };
  const w = new TokenWorker(store, config);
  const calls = [];
  w.collect = async (opts) => {
    calls.push(opts);
    store.add(4);
  };

  await w.triggerBatch('Test');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { count: 4, dbPath: '/tmp/x.sqlite', proxy: undefined });
  assert.equal(store.count(), 7);
  assert.equal(w.isCollecting, false);
});

test('triggerBatch skips while a collection is already in flight', async () => {
  const store = fakeStore(0);
  const w = new TokenWorker(store, { tokenTarget: 10, tokenLowWater: 5, tokenBatch: 2 });
  let release;
  let callCount = 0;
  w.collect = () => {
    callCount++;
    return new Promise((r) => (release = r));
  };

  const first = w.triggerBatch('First');
  await w.triggerBatch('Second');
  assert.equal(callCount, 1, 'second trigger must be skipped');
  assert.equal(w.isCollecting, true);
  release();
  await first;
  assert.equal(w.isCollecting, false);
});

test('triggerBatch swallows collector errors and clears the in-flight flag', async () => {
  const w = new TokenWorker(fakeStore(0), { tokenTarget: 10, tokenLowWater: 5, tokenBatch: 2 });
  w.collect = async () => {
    throw new Error('browser missing');
  };
  await assert.doesNotReject(() => w.triggerBatch('Failing'));
  assert.equal(w.isCollecting, false);
});

test('start triggers immediately below low water and stops cleanly', () => {
  const store = fakeStore(0);
  const w = new TokenWorker(store, { tokenTarget: 10, tokenLowWater: 5, tokenBatch: 2 });
  let called = 0;
  w.collect = async () => {
    called++;
  };

  w.start();
  assert.equal(w.running, true);
  assert.ok(w.timer, 'a check timer is scheduled');
  assert.equal(called, 1, 'below low water -> initial batch');

  w.start(); // idempotent while running
  assert.equal(called, 1);

  w.stop();
  assert.equal(w.running, false);
  assert.equal(w.timer, null);
});

test('start does not collect when the pool is already above low water', () => {
  const store = fakeStore(50);
  const w = new TokenWorker(store, { tokenTarget: 10, tokenLowWater: 5, tokenBatch: 2 });
  let called = 0;
  w.collect = async () => {
    called++;
  };
  w.start();
  assert.equal(called, 0);
  w.stop();
});

test('checkAndReplenish collects under target and reschedules', async () => {
  const store = fakeStore(6);
  const w = new TokenWorker(store, { tokenTarget: 10, tokenLowWater: 5, tokenBatch: 2 });
  let called = 0;
  w.collect = async () => {
    called++;
    store.add(2);
  };
  w.running = true;
  w.scheduleNextCheck = function (ms) {
    this.lastDelay = ms;
  };
  await w.checkAndReplenish();
  assert.equal(called, 1);
  assert.equal(store.count(), 8);
  assert.equal(w.lastDelay, 60000);

  // Now at/above target: no collection, long delay.
  store.add(5);
  await w.checkAndReplenish();
  assert.equal(called, 1);
  assert.equal(w.lastDelay, 600000);
});
