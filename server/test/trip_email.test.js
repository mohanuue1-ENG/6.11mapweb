import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestContext, bearer, randomPassword } from './helpers.js';

let ctx, a, driverSession;
const V1 = '/api/v1';
const as = (session) => ({ post: (path, body) => ctx.api().post(V1 + path).set(bearer(session)).send(body) });
const fix = (secondsAgo, lat, lng) => ({ latitude: lat, longitude: lng, gpsTimestamp: new Date(Date.now() - secondsAgo * 1000).toISOString(), accuracyMeters: 8 });
const waitForMail = async (count) => {
  for (let i = 0; i < 40 && ctx.mail.length < count; i += 1) await new Promise((r) => setTimeout(r, 25));
};

before(async () => {
  ctx = await createTestContext({ TRIP_END_EMAILS: 'true' });
  a = await ctx.registerCompany('Trip Mail Co');
  const truck = (await as(a).post('/trucks', { truckNumber: 'M-1' })).body.truck;
  const email = `tm-${crypto.randomBytes(3).toString('hex')}@example.test`;
  const password = randomPassword();
  const driver = (await as(a).post('/drivers', { name: 'Hodan Ali', login: { email, password } })).body.driver;
  await as(a).post('/assignments', { driverId: driver.id, truckId: truck.id });
  const login = await ctx.api().post(`${V1}/auth/login`).set('X-Client-Type', 'mobile').send({ email, password });
  driverSession = login.body;
});
after(async () => {
  await ctx.db.close();
});

test('when a trip ends, the owner gets a report by email (no money in it)', async () => {
  const start = await as(driverSession).post('/trips/start', fix(20, 32.7767, -96.797));
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const before = ctx.mail.length;
  const end = await as(driverSession).post(`/trips/${start.body.trip.id}/end`, fix(2, 29.7604, -95.3698));
  assert.equal(end.status, 200, JSON.stringify(end.body));

  await waitForMail(before + 1);
  assert.equal(ctx.mail.length, before + 1);
  const mail = ctx.mail.at(-1);
  assert.equal(mail.to, a.email);
  assert.match(mail.subject, /Trip ended: Hodan Ali, truck M-1/);
  for (const part of ['Driver: Hodan Ali', 'Truck: M-1', 'From: 32.7767, -96.7970', 'To: 29.7604, -95.3698', 'Driving time:', 'Distance:']) assert.ok(mail.text.includes(part), part);
  assert.doesNotMatch(mail.text, /cash|pay/i);
});

test('the trip ends fine even if the email cannot be sent', async () => {
  const failing = await createTestContext({ TRIP_END_EMAILS: 'true' }, { mailer: { configured: true, send: async () => { throw new Error('smtp down'); } } });
  try {
    const owner = await failing.registerCompany('Broken Mail Co');
    const send = (s, path, body) => failing.api().post(V1 + path).set(bearer(s)).send(body);
    const truck = (await send(owner, '/trucks', { truckNumber: 'B-1' })).body.truck;
    const email = `bm-${crypto.randomBytes(3).toString('hex')}@example.test`;
    const password = randomPassword();
    const driver = (await send(owner, '/drivers', { name: 'Test Driver', login: { email, password } })).body.driver;
    await send(owner, '/assignments', { driverId: driver.id, truckId: truck.id });
    const session = (await failing.api().post(`${V1}/auth/login`).set('X-Client-Type', 'mobile').send({ email, password })).body;
    const start = await send(session, '/trips/start', fix(20, 32.7, -96.8));
    const end = await send(session, `/trips/${start.body.trip.id}/end`, fix(2, 32.8, -96.7));
    assert.equal(end.status, 200);
  } finally {
    await failing.db.close();
  }
});
