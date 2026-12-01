import test from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKED_MODELS, normModel, matchModel, isBlocked, providerOf, allows } from '../src/models.mjs';

test('isBlocked：Fable 各種寫法都擋', () => {
  for (const m of ['fable', 'FABLE', ' Fable ', 'claude-fable', ' Claude-Fable ', 'claude-fable-5', 'Claude-Fable-x']) assert.equal(isBlocked(m), true, m);
  for (const m of ['sonnet', 'claude-sonnet-4-5']) assert.equal(isBlocked(m), false, m);
  assert.equal(isBlocked('x-1', ['x-*']), true);
  assert.ok(Object.isFrozen(BLOCKED_MODELS));
});

test('normModel、matchModel', () => {
  assert.equal(normModel(null), '');
  assert.equal(normModel(' Opus '), 'opus');
  assert.equal(matchModel('claude-sonnet-*', 'Claude-Sonnet-4-5'), true);
  assert.equal(matchModel('haiku', 'haiku-2'), false);
});

test('providerOf', () => {
  assert.equal(providerOf('gemini-3-flash'), 'agy');
  assert.equal(providerOf('Opus'), 'claude');
  assert.equal(providerOf('claude-x'), 'claude');
});

test('allows：帳號清單與 Fable 封鎖', () => {
  const c = { models: ['haiku', 'sonnet', 'claude-sonnet-*', 'claude-haiku-*'] };
  assert.equal(allows(c, 'haiku'), true);
  assert.equal(allows(c, 'claude-sonnet-4-5'), true);
  for (const m of ['opus', 'claude-opus-4-1', 'fable']) assert.equal(allows(c, m), false, m);
  const d = { models: ['opus', 'claude-opus-*'] };
  assert.equal(allows(d, 'opus'), true);
  assert.equal(allows(d, 'fable'), false);
  assert.equal(allows({ models: ['claude-*'] }, 'claude-fable-1'), false);
  assert.equal(allows({ models: null }, 'gemini-3-flash'), true);
});

test('isBlocked：fable、claude-fable 開頭的變體一律擋（含 [1m]、-5），allows 也擋', () => {
  for (const m of ['fable[1m]', 'Fable-5', ' FABLE[1M] ', 'claude-fable[1m]', 'claude-fable5', 'fablex']) {
    assert.equal(isBlocked(m), true, m);
    assert.equal(allows({ models: null }, m), false, m);
    assert.equal(allows({ models: ['*'] }, m), false, m);
  }
  for (const m of ['claude-sonnet-4-5', 'opus', 'gemini-3-flash', 'x-fable']) assert.equal(isBlocked(m), false, m);
});
