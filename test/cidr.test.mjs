import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTrustMatcher } from '../src/cidr.mjs';

test('CIDR：172.18.0.5 在 172.16.0.0/12 內才受信任', () => {
  const m = makeTrustMatcher(['172.16.0.0/12']);
  assert.equal(m('172.18.0.5'), true);
  assert.equal(m('::ffff:172.18.0.5'), true);
  assert.equal(m('172.32.0.1'), false);
  assert.equal(m('10.0.0.1'), false);
  assert.equal(m('::1'), false);
});

test('CIDR：IPv6 與精確 IP', () => {
  const m = makeTrustMatcher(['::1/128', '127.0.0.1', 'fd00::/8']);
  assert.equal(m('::1'), true);
  assert.equal(m('127.0.0.1'), true);
  assert.equal(m('127.0.0.2'), false);
  assert.equal(m('fd12:3456::7'), true);
  assert.equal(m('fe80::1'), false);
  assert.equal(m('garbage'), false);
});

test('CIDR：格式不合法就丟錯', () => {
  assert.throws(() => makeTrustMatcher(['1.2.3.4/33']));
  assert.throws(() => makeTrustMatcher(['nope']));
});
