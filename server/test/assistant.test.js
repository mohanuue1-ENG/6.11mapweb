import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestContext, bearer, randomPassword } from './helpers.js';
import { normalize, detectLang } from '../src/services/assistant.js';

let ctx, a, b, driverSession, truckA, driverA;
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
  truckA = truck;
  driverA = driver;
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
  // Two finished trips in the last 2 days (45 and 20 miles).
  for (const [hoursAgo, meters, secs] of [[5, 72420, 5400], [30, 32187, 2400]]) {
    await ctx.db.query(
      `INSERT INTO trips (company_id, driver_id, truck_id, status, start_latitude, start_longitude, start_gps_timestamp, started_at,
                          end_latitude, end_longitude, end_gps_timestamp, ended_at, duration_seconds, distance_meters)
       VALUES ($1, $2, $3, 'COMPLETED', 32.7767, -96.797, now() - ($4 || ' hours')::interval, now() - ($4 || ' hours')::interval,
               29.7604, -95.3698, now(), now(), $5, $6)`,
      [a.companyId, driverA.id, truckA.id, String(hoursAgo), secs, meters],
    );
  }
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

  const reply2 = await ask(a, 'gaari 5 xagee yaal?');
  assert.match(reply2.reply, /T-05/);
  assert.match(reply2.reply, /is moving/);
  assert.match(reply2.reply, /Speed:/);

  assert.match((await ask(a, 'abc1234')).reply, /T-05/);
  assert.match((await ask(a, 'xagee yahay Hodan?')).reply, /T-05/);
  assert.match((await ask(a, 'where is T-06')).reply, /not sent a location/);
});

test('tracking: fleet summary and lists', async () => {
  const sum = await ask(a, 'fleet summary');
  assert.match(sum.reply, /2 trucks/);
  assert.match(sum.reply, /Moving: 1/);
  assert.match(sum.reply, /No data yet: 1/);

  assert.match((await ask(a, 'immisa gaari ayaa jira?')).reply, /Your fleet: 2 trucks/);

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

test('help: how-to answers with a link', async () => {
  const addTruck = await ask(a, 'how do I add a truck?');
  assert.match(addTruck.reply, /Add truck/);
  assert.equal(addTruck.link.to, '/company/trucks');

  const addDriver = await ask(a, 'how do I add a driver?');
  assert.match(addDriver.reply, /Add driver/);
  assert.equal(addDriver.link.to, '/company/drivers');

  assert.equal((await ask(a, 'how do I assign a driver to a truck')).link.to, '/company/trucks');
  assert.match((await ask(a, 'how do I create a load')).reply, /New load/);
  assert.match((await ask(a, 'how do I change my password')).reply, /Change password/);
});

test('super admin gets admin help, no tracking, and greetings and unknown questions are handled', async () => {
  const admin = await ctx.createSuperAdmin();
  const res = await ask(admin, 'how do I block a company?');
  assert.equal(res.link.to, '/superadmin/companies');
  assert.doesNotMatch((await ask(admin, 'where is truck 5?')).reply, /T-05/);
  assert.match((await ask(a, 'hello')).reply, /Hello/);
  assert.match((await ask(a, 'salaan')).reply, /Hello/);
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

test('jobs: where did a truck or driver go, and make a report', async () => {
  const route = await ask(a, 'where did Hodan go in the last 7 days?');
  assert.match(route.reply, /T-05/);
  assert.match(route.reply, /2 trips, 65.0 mi in total/);
  assert.match(route.reply, /32\.7767, -96\.7970 → 29\.7604, -95\.3698/);
  assert.equal(route.link.to, '/company/gps-history');

  const today = await ask(a, 'where did truck 5 go today?');
  assert.match(today.reply, /last 24 hours: 1 trip, 45\.0 mi/);
  assert.match((await ask(a, 'where did T-06 go yesterday')).reply, /no trips were recorded/);
  assert.match((await ask(a, 'where did it go?')).reply, /Which truck or driver/);

  const one = await ask(a, 'make a report for truck 5 this week');
  assert.match(one.reply, /Trips: 2/);
  assert.match(one.reply, /Distance: 65.0 mi/);
  assert.match(one.reply, /Driving time: 2 h 10 min/);
  assert.match(one.reply, /Drivers: Hodan Ali/);
  assert.equal(one.link.to, '/company/reports');

  const fleet = await ask(a, 'make a report');
  assert.match(fleet.reply, /Report for your fleet, the last 7 days/);
  assert.match(fleet.reply, /Trips: 2/);
  assert.match(fleet.reply, /• T-05: 65.0 mi, 2 trips/);

  // Another company sees none of it.
  const other = await ask(b, 'make a report');
  assert.match(other.reply, /Trips: 0/);
  assert.doesNotMatch((await ask(b, 'where did Hodan go?')).reply, /T-05/);
});

test('actions: message a driver only after the person confirms, with fixed text and no money', async () => {
  const mailBefore = ctx.mail.length;

  // 1. Ask the driver to turn on location: a proposal first, nothing is sent yet.
  const p1 = await ask(a, 'ask Hodan to turn on location');
  assert.match(p1.reply, /Hodan Ali/);
  assert.match(p1.reply, /h\*\*\*@example\.test|\*\*\*@example\.test/);
  assert.ok(p1.action?.id);
  assert.equal(ctx.mail.length, mailBefore);

  // Only the same person can confirm it; another company cannot.
  assert.equal((await as(b).post('/assistant/confirm', { actionId: p1.action.id })).status, 404);
  const ok = await as(a).post('/assistant/confirm', { actionId: p1.action.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.emailSent, true);
  assert.equal(ctx.mail.length, mailBefore + 1);
  assert.match(ctx.mail.at(-1).subject, /turn on your location/i);
  assert.match(ctx.mail.at(-1).text, /Hodan Ali/);
  // Once only.
  assert.equal((await as(a).post('/assistant/confirm', { actionId: p1.action.id })).status, 404);

  // The audit log records it.
  const log = await ctx.db.query(`SELECT 1 FROM audit_logs WHERE action = 'ASSISTANT_DRIVER_MESSAGE' AND company_id = $1`, [a.companyId]);
  assert.equal(log.rows.length, 1);

  // 2. Cancel sends nothing.
  const p2 = await ask(a, 'tell truck 5 driver to open gps');
  assert.ok(p2.action?.id);
  assert.equal((await as(a).post('/assistant/confirm', { actionId: p2.action.id, cancel: true })).status, 200);
  assert.equal((await as(a).post('/assistant/confirm', { actionId: p2.action.id })).status, 404);
  assert.equal(ctx.mail.length, mailBefore + 1);

  // 3. Check-in: the truck is moving, so no message is proposed.
  const moving = await ask(a, 'check on truck 5');
  assert.match(moving.reply, /moving right now/);
  assert.equal(moving.action, undefined);
  // Make it stand still for 20 minutes, and the assistant proposes "Are you driving?".
  await ctx.db.query(`UPDATE current_locations SET speed_mps = 0, gps_timestamp = now() - interval '12 minutes' WHERE truck_id = $1`, [truckA.id]);
  const idle = await ask(a, 'are you driving? check on Hodan');
  assert.match(idle.reply, /Are you driving\?/);
  const sentIdle = await as(a).post('/assistant/confirm', { actionId: idle.action.id });
  assert.equal(sentIdle.status, 200);
  assert.match(ctx.mail.at(-1).text, /move for 12 minutes/);
});

test('actions: send a load to its driver (no money in it), and questions to the assistant are not actions', async () => {
  const load = await as(a).post('/loads', {
    loadNumber: 'LD-777', loadDate: '2026-12-01', broker: 'Acme Brokers', pickupLocation: 'Dallas, TX', pickupTime: '08:00',
    dropoffLocation: 'Houston, TX', dropoffTime: '16:30', cashInCents: 123456, driverId: driverA.id, truckId: truckA.id,
  });
  assert.equal(load.status, 201, JSON.stringify(load.body));

  const p = await ask(a, 'send load LD-777 to the driver');
  assert.ok(p.action?.id, JSON.stringify(p));
  const before = ctx.mail.length;
  assert.equal((await as(a).post('/assistant/confirm', { actionId: p.action.id })).status, 200);
  assert.equal(ctx.mail.length, before + 1);
  const mail = ctx.mail.at(-1);
  assert.match(mail.subject, /Load #LD-777: Dallas, TX → Houston, TX/);
  for (const part of ['Acme Brokers', 'Pickup: Dallas, TX, 08:00', 'Dropoff: Houston, TX, 16:30', 'Truck: T-05']) assert.ok(mail.text.includes(part), part);
  assert.doesNotMatch(mail.text, /1234|123456|cash|pay/i);

  // By driver name: the driver's open load.
  assert.ok((await ask(a, 'email Hodan her load details')).action?.id);
  // Unknown load number, and nothing to guess.
  assert.match((await ask(a, 'send load to someone')).reply, /Which load/);
  // "tell me" / "send me" are questions, not messages to a driver.
  assert.equal((await ask(a, 'tell me the location of truck 5')).action, undefined);
  assert.equal((await ask(a, 'send me the load list')).action, undefined);
  // Another company cannot use this company's load.
  assert.equal((await ask(b, 'send load LD-777 to the driver')).action, undefined);
  // Super admin has no confirm.
  const root = await ctx.createSuperAdmin();
  assert.equal((await as(root).post('/assistant/confirm', { actionId: p.action.id })).status, 403);
});

test('actions: assign a load to a driver from the chat, then send it', async () => {
  const mk = (n) => as(a).post('/loads', { loadNumber: n, loadDate: '2026-12-02', broker: 'Zed Brokers', pickupLocation: 'Austin, TX', pickupTime: '08:00', dropoffLocation: 'El Paso, TX', dropoffTime: '18:00', cashInCents: 99900 });
  assert.equal((await mk('LD-900')).status, 201);

  const p = await ask(a, 'assign load LD-900 to Hodan');
  assert.ok(p.action?.id, JSON.stringify(p));
  assert.equal(p.action.button, 'Assign & send');
  assert.match(p.reply, /assign load \*\*#LD-900\*\* to \*\*Hodan Ali\*\* \(truck T-05\)/);
  // Nothing has changed yet.
  const before = (await ctx.db.query(`SELECT driver_id, truck_id FROM loads WHERE load_number = 'LD-900'`)).rows[0];
  assert.equal(before.driver_id, null);

  const mailBefore = ctx.mail.length;
  const done = await as(a).post('/assistant/confirm', { actionId: p.action.id });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.assigned, true);
  assert.equal(done.body.loadNumber, 'LD-900');
  const after = (await ctx.db.query(`SELECT driver_id, truck_id, status FROM loads WHERE load_number = 'LD-900'`)).rows[0];
  assert.equal(after.driver_id, driverA.id);
  assert.equal(after.truck_id, truckA.id);
  assert.equal(after.status, 'assigned');
  assert.equal(ctx.mail.length, mailBefore + 1);
  assert.match(ctx.mail.at(-1).subject, /Load #LD-900: Austin, TX → El Paso, TX/);
  assert.doesNotMatch(ctx.mail.at(-1).text, /999|cash|pay/i);
  assert.equal((await ctx.db.query(`SELECT 1 FROM audit_logs WHERE action = 'LOAD_ASSIGNED' AND company_id = $1`, [a.companyId])).rows.length, 1);

  // Already there: no proposal. Missing pieces: a question. A picked-up load cannot be moved by the chat.
  assert.match((await ask(a, 'assign load LD-900 to Hodan')).reply, /already assigned to Hodan Ali/);
  assert.match((await ask(a, 'assign load LD-900')).reply, /Which driver/);
  assert.match((await ask(a, 'assign a load to Hodan')).reply, /Which load/);
  await ctx.db.query(`UPDATE loads SET status = 'picked_up' WHERE load_number = 'LD-900'`);
  assert.match((await ask(a, 'assign load LD-900 to truck 6')).reply, /no driver assigned/);
  assert.match((await ask(a, 'assign load LD-900 to Hodan')).reply, /already picked up/);

  // Another company cannot assign this company's load or driver.
  assert.equal((await ask(b, 'assign load LD-900 to Hodan')).action, undefined);
  assert.equal((await as(b).post('/assistant/confirm', { actionId: p.action.id })).status, 404);
});

test('a name with one wrong letter still finds the driver', async () => {
  assert.match((await ask(a, 'where is Hodin')).reply, /T-05/);
  assert.match((await ask(a, 'ask Hodin to turn on location')).reply, /Hodan Ali/);
});
