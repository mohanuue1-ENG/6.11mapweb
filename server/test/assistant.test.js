import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestContext, bearer, randomPassword } from './helpers.js';
import { normalize, detectLang } from '../src/services/assistant.js';

let ctx, a, b, driverSession;
const V1 = '/api/v1';
const as = (session) => ({
  get: (path) => ctx.api().get(V1 + path).set(bearer(session)),
  post: (path, body) => ctx.api().post(V1 + path).set(bearer(session)).send(body),
});
const ask = async (session, message) => {
  const res = await as(session).post('/assistant', { message });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  ctx = await createTestContext({ ASSISTANT_RATE_LIMIT_PER_MINUTE: '500' });
  a = await ctx.registerCompany('Alpha Freight');
  b = await ctx.registerCompany('Bravo Haulers');

  const truck = (await as(a).post('/trucks', { truckNumber: 'T-05', plateNumber: 'ABC1234' })).body.truck;
  await as(a).post('/trucks', { truckNumber: 'T-06' }); // no location yet
  const email = `ast-${crypto.randomBytes(3).toString('hex')}@example.test`;
  const password = randomPassword();
  const driver = (await as(a).post('/drivers', { name: 'Hodan Ali', login: { email, password } })).body.driver;
  await as(a).post('/assignments', { driverId: driver.id, truckId: truck.id });
  await ctx.db.query(`UPDATE driver_truck_assignments SET start_at = now() - interval '1 hour' WHERE driver_id = $1`, [driver.id]);
  const login = await ctx.api().post(`${V1}/auth/login`).set('X-Client-Type', 'mobile').send({ email, password });
  assert.equal(login.status, 200);
  driverSession = login.body;
  const up = await as(driverSession).post('/gps/locations/batch', {
    batchId: crypto.randomUUID(),
    locations: [{ eventId: crypto.randomUUID(), latitude: 32.7767, longitude: -96.797, gpsTimestamp: new Date(Date.now() - 30000).toISOString(), accuracyMeters: 8, speedMps: 20, headingDegrees: 90 }],
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
});
after(async () => {
  await ctx.db.close();
});

test('helpers: normalize and language detection', () => {
  assert.equal(normalize('  Xaggee yahay GAARI-5?! '), 'xaggee yahay gaari 5');
  assert.equal(detectLang('gaari 5 xagee yaal?'), 'so');
  assert.equal(detectLang('where is truck 5?'), 'en');
});

test('only dashboard roles may ask, and the message is validated', async () => {
  assert.equal((await ctx.api().post(`${V1}/assistant`).send({ message: 'hi' })).status, 401);
  assert.equal((await as(driverSession).post('/assistant', { message: 'hi' })).status, 403);
  assert.equal((await as(a).post('/assistant', {})).status, 400);
  assert.equal((await as(a).post('/assistant', { message: 'x'.repeat(301) })).status, 400);
  assert.equal((await as(a).post('/assistant', { message: 'hi', companyId: b.companyId })).status, 400);
});

test('tracking: where is a truck (English and Somali), found by number, plate or driver', async () => {
  const en = await ask(a, 'where is truck 5?');
  assert.match(en.reply, /T-05/);
  assert.match(en.reply, /moving/);
  assert.match(en.reply, /45 mph/);
  assert.equal(en.link.to, '/company/live-tracking');

  const so = await ask(a, 'gaari 5 xagee yaal?');
  assert.match(so.reply, /T-05/);
  assert.match(so.reply, /wuu socdaa/);
  assert.match(so.reply, /Xawaaraha/);

  assert.match((await ask(a, 'abc1234')).reply, /T-05/);
  assert.match((await ask(a, 'xagee yahay Hodan?')).reply, /T-05/);
  assert.match((await ask(a, 'where is T-06')).reply, /not sent a location/);
});

test('tracking: fleet summary and lists', async () => {
  const sum = await ask(a, 'fleet summary');
  assert.match(sum.reply, /2 trucks/);
  assert.match(sum.reply, /Moving: 1/);
  assert.match(sum.reply, /No data yet: 1/);

  const so = await ask(a, 'immisa gaari ayaa jira?');
  assert.match(so.reply, /Gaadiidkaaga: 2/);

  assert.match((await ask(a, 'which trucks are moving')).reply, /Moving: 1\. T-05/);
  assert.match((await ask(a, 'which trucks are offline')).reply, /No trucks offline/);
});

test('tracking never shows another company\'s trucks', async () => {
  const res = await ask(b, 'where is truck 5?');
  assert.doesNotMatch(res.reply, /T-05|Hodan/);
  const sum = await ask(b, 'fleet summary');
  assert.match(sum.reply, /0 trucks/);
  assert.doesNotMatch((await ask(b, 'xagee yahay Hodan?')).reply, /T-05/);
});

test('help: how-to answers with a link, in both languages', async () => {
  const addTruck = await ask(a, 'how do I add a truck?');
  assert.match(addTruck.reply, /Add truck/);
  assert.equal(addTruck.link.to, '/company/trucks');

  const addDriver = await ask(a, 'sidee darawal ugu daraa?');
  assert.match(addDriver.reply, /Add driver/);
  assert.equal(addDriver.link.to, '/company/drivers');

  assert.equal((await ask(a, 'how do I assign a driver to a truck')).link.to, '/company/trucks');
  assert.match((await ask(a, 'sidee load u sameeyaa')).reply, /New load/);
  assert.match((await ask(a, 'how do I change my password')).reply, /Change password/);
});

test('super admin gets admin help, no tracking, and greetings and unknown questions are handled', async () => {
  const admin = await ctx.createSuperAdmin();
  const res = await ask(admin, 'how do I block a company?');
  assert.equal(res.link.to, '/superadmin/companies');
  assert.doesNotMatch((await ask(admin, 'where is truck 5?')).reply, /T-05/);
  assert.match((await ask(a, 'hello')).reply, /Hello/);
  assert.match((await ask(a, 'salaan')).reply, /Salaan/);
  const unknown = await ask(a, 'qwerty zxcv');
  assert.ok(unknown.suggestions.length > 0);
});

test('the assistant is rate limited', async () => {
  const small = await createTestContext({ ASSISTANT_RATE_LIMIT_PER_MINUTE: '3' });
  try {
    const admin = await small.registerCompany('Limit Co');
    const post = () => small.api().post(`${V1}/assistant`).set(bearer(admin)).send({ message: 'hello' });
    for (let i = 0; i < 3; i += 1) assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 429);
  } finally {
    await small.db.close();
  }
});
