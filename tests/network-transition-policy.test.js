import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NETWORK_MIGRATION_BLOCKED,
  assertNetworkWorkAllowed,
  networkWorkBlocked,
  publishNetworkWorkTransition,
  setNetworkActivityPolicy,
  subscribeNetworkWorkTransitions,
} from '../src/main/torrent-policy.js';

const subscriptions = new Set();
function subscribe(listener) {
  const unsubscribe = subscribeNetworkWorkTransitions(listener);
  subscriptions.add(unsubscribe);
  return unsubscribe;
}

test.afterEach(() => {
  for (const unsubscribe of subscriptions) unsubscribe();
  subscriptions.clear();
  setNetworkActivityPolicy();
});

test('transition publication is explicit, ordered, and deduplicated', () => {
  let state = { migration: false, restart: false };
  setNetworkActivityPolicy(() => state);
  const events = [];
  subscribe(event => events.push(event));

  const first = publishNetworkWorkTransition();
  assert.equal(first.blocked, false);
  assert.equal(events.length, 1);
  assert.equal(events[0], first);
  const firstEpoch = first.epoch;

  assert.equal(publishNetworkWorkTransition().epoch, firstEpoch,
    'an unchanged observation must not advance the epoch');
  assert.equal(events.length, 1);

  state = { migration: true, restart: false };
  assert.equal(events.length, 1, 'changing the provider result must not implicitly publish');
  const second = publishNetworkWorkTransition();
  assert.equal(second.blocked, true);
  assert.equal(second.epoch, firstEpoch + 1);
  assert.equal(events.length, 2);
  assert.equal(events[1], second);
  assert.equal(publishNetworkWorkTransition().epoch, second.epoch);
  assert.equal(events.length, 2);
});

test('provider replacement is an observation change and does not reset epoch', () => {
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  const events = [];
  subscribe(event => events.push(event));
  const first = publishNetworkWorkTransition();

  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  assert.equal(events.length, 1, 'provider replacement alone must not invoke listeners');
  const second = publishNetworkWorkTransition();
  assert.equal(second.blocked, false);
  assert.equal(second.epoch, first.epoch + 1,
    'a replacement provider must invalidate the last observation without resetting epoch');
  assert.equal(events.length, 2);
  assert.equal(events[1], second);
});

test('listener exceptions are isolated and unsubscribe stops delivery', () => {
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  const events = [];
  subscribe(() => { throw new Error('listener failed'); });
  const unsubscribe = subscribe(event => events.push(event));

  const first = publishNetworkWorkTransition();
  assert.equal(events.length, 1);
  assert.equal(events[0], first);
  unsubscribe();

  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  assert.doesNotThrow(() => publishNetworkWorkTransition());
  assert.equal(events.length, 1, 'an unsubscribed listener must not receive later transitions');
});

test('provider failure publishes fail-closed and preserves existing gate semantics', () => {
  setNetworkActivityPolicy(() => { throw new Error('policy unavailable'); });
  const events = [];
  subscribe(event => events.push(event));

  const transition = publishNetworkWorkTransition();
  assert.equal(transition.blocked, true);
  assert.equal(networkWorkBlocked(), true);
  assert.throws(() => assertNetworkWorkAllowed(), error => {
    assert.equal(error.code, NETWORK_MIGRATION_BLOCKED);
    return true;
  });
  assert.equal(events.length, 1);
  assert.equal(events[0], transition);
});

test('reentrant publication delivers epochs in allocation order to every listener', () => {
  let state = { migration: false, restart: false };
  setNetworkActivityPolicy(() => state);
  const firstListener = [], secondListener = [];
  let nested = false;
  subscribe(event => {
    firstListener.push(event.epoch);
    if (!nested) {
      nested = true;
      state = { migration: true, restart: false };
      setNetworkActivityPolicy(() => state);
      publishNetworkWorkTransition();
    }
  });
  subscribe(event => secondListener.push(event.epoch));

  const first = publishNetworkWorkTransition();
  assert.deepEqual(firstListener, [first.epoch, first.epoch + 1]);
  assert.deepEqual(secondListener, [first.epoch, first.epoch + 1],
    'a nested newer publication must not overtake the outer epoch for another listener');
});

test('duplicate subscriptions have independent unsubscribe records', () => {
  let state = { migration: false, restart: false };
  setNetworkActivityPolicy(() => state);
  let calls = 0;
  const listener = () => { calls++; };
  const unsubscribeFirst = subscribe(listener);
  const unsubscribeSecond = subscribe(listener);

  publishNetworkWorkTransition();
  assert.equal(calls, 2, 'the same callback subscribed twice must have two registrations');

  unsubscribeFirst();
  state = { migration: true, restart: false };
  publishNetworkWorkTransition();
  assert.equal(calls, 3, 'unsubscribing one duplicate must leave the other registration active');

  unsubscribeSecond();
  state = { migration: false, restart: false };
  setNetworkActivityPolicy(() => state);
  publishNetworkWorkTransition();
  assert.equal(calls, 3, 'unsubscribing the second duplicate must disable the remaining registration');
});
