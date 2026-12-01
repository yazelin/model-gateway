import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';

function load(extra = {}, acct = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  const f = path.join(dir, 'c.json');
  fs.writeFileSync(f, JSON.stringify({ accounts: [{ name: 'a', home: '/h', lockFile: '/l', ...acct }], ...extra }));
  try { return loadConfig(f); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('provider 只接受 agy、claude', () => {
  assert.throws(() => load({}, { provider: 'gpt' }), /provider 只能是/);
  assert.equal(load({}, { provider: 'claude', models: ['haiku'] }).accounts[0].provider, 'claude');
});

test('claude 帳號必須設 models', () => {
  assert.throws(() => load({}, { provider: 'claude' }), /帳號 a 的 provider 是 claude，要設定 models/);
  assert.throws(() => load({}, { provider: 'claude', models: [] }), /要設定 models/);
});

test('models 每項要是非空字串', () => {
  assert.throws(() => load({}, { models: [''] }));
  assert.throws(() => load({}, { models: [1] }));
});

test('agy 沒寫 models 得 null', () => {
  assert.equal(load().accounts[0].models, null);
  assert.deepEqual(load({}, { models: ['x'] }).accounts[0].models, ['x']);
});

test('claudeBin 與 blockedModels 預設值與讀取', () => {
  const d = load();
  assert.equal(d.claudeBin, 'claude');
  assert.deepEqual(d.blockedModels, []);
  const c = load({ claudeBin: '/x/claude', blockedModels: ['x'] });
  assert.equal(c.claudeBin, '/x/claude');
  assert.deepEqual(c.blockedModels, ['x']);
});

test('blockedModels 每項要是非空字串', () => {
  assert.throws(() => load({ blockedModels: [''] }), /blockedModels/);
  assert.throws(() => load({ blockedModels: [1] }), /blockedModels/);
  assert.throws(() => load({ blockedModels: 'x' }), /blockedModels/);
  assert.deepEqual(load({ blockedModels: ['x-*'] }).blockedModels, ['x-*']);
  assert.deepEqual(load({}).blockedModels, []);
});
