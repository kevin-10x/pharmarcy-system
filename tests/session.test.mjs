import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSession, verifySession, SESSION_MAX_AGE } from '../src/lib/token.ts';

const configure = () => {
  process.env.AUTH_SECRET = 'test-only-secret-with-at-least-32-chars';
  process.env.ADMIN_PASSWORD = 'local-test-only';
  process.env.DATABASE_URL = 'postgresql://invalid.example/test';
  process.env.DIRECT_URL = 'postgresql://invalid.example/test';
};
test('anonymous and unconfigured sessions fail closed', async () => {
  configure();
  assert.equal(await verifySession(undefined), false);
  const token = await createSession();
  for (const name of ['AUTH_SECRET','ADMIN_PASSWORD','DATABASE_URL','DIRECT_URL']) {
    configure();
    delete process.env[name];
    assert.equal(await verifySession(token), false);
    await assert.rejects(createSession());
  }
  configure();
  process.env.AUTH_SECRET = 'short';
  assert.equal(await verifySession(token), false);
});
test('valid, unique sessions; forged, old and malformed tokens rejected', async () => {
  configure();
  const token = await createSession();
  assert.notEqual(token, await createSession());
  assert.equal(await verifySession(token), true);
  assert.equal(await verifySession(token.slice(0,-1) + (token.endsWith('0')?'1':'0')), false);
  assert.equal(await verifySession('abc'), false);
  assert.equal(await verifySession('a'.repeat(64)), false);
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + SESSION_MAX_AGE * 1000 + 1000;
    assert.equal(await verifySession(token), false);
  } finally { Date.now = originalNow; }
});
