import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPusher } from '../src/services/push.js';

const db = (tokens) => ({ query: async (sql) => (sql.startsWith('SELECT') ? { rows: tokens.map((token) => ({ token })) } : { rows: [] }) });

test('push: a refused ticket and a failed receipt are written to the log with the reason', async () => {
  const logged = [];
  const orig = console.error;
  console.error = (m) => logged.push(String(m));
  try {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push(url);
      if (url.endsWith('/send')) return { json: async () => ({ data: [{ status: 'ok', id: 'r1' }, { status: 'error', message: 'bad token', details: { error: 'DeviceNotRegistered' } }] }) };
      return { json: async () => ({ data: { r1: { status: 'error', message: 'Unable to retrieve the FCM server key', details: { error: 'InvalidCredentials' } } } }) };
    };
    const pusher = createPusher({ pushNotifications: true }, { fetchImpl, receiptDelayMs: 0 });
    const res = await pusher.send(db(['ExponentPushToken[a]', 'ExponentPushToken[b]']), 'u1', { title: 't', body: 'b' });
    assert.equal(res.sent, 2);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(logged.some((l) => /Expo refused: DeviceNotRegistered/.test(l)), logged.join('|'));
    assert.ok(logged.some((l) => /not delivered: InvalidCredentials.*Firebase key/.test(l)), logged.join('|'));
    assert.equal(calls.length, 2);
  } finally {
    console.error = orig;
  }
});

test('push: switched off means nothing is sent', async () => {
  const pusher = createPusher({ pushNotifications: false }, { fetchImpl: async () => { throw new Error('should not be called'); } });
  assert.deepEqual(await pusher.send(db(['x']), 'u1', { title: 't', body: 'b' }), { sent: 0 });
});
