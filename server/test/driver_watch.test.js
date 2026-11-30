import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestContext, bearer, randomPassword } from './helpers.js';
import { runDriverWatch, startDriverWatch } from '../src/services/driverWatch.js';

let ctx, a, truck, driver, pusherCalls, pusher;
const V1 = '/api/v1';
const as = (session) => ({
  post: (path, body) => ctx.api().post(V1 + path).set(bearer(session)).send(body),
});
const minutesAgo = (m) => new Date(Date.now() - m * 60000);
const run = () => runDriverWatch({ db: ctx.db, config: ctx.config, mailer: ctx.app.locals.mailer, pusher });

async function point(minutes, { lat = 32.7767, lng = -96.797, speed = 0 } = {}) {
  await ctx.db.query(
    `INSERT INTO location_history (event_id, company_id, driver_id, truck_id, latitude, longitude, accuracy_meters, speed_mps, gps_timestamp)
     VALUES ($1, $2, $3, $4, $5, $6, 8, $7, $8)`,
    [crypto.randomUUID(), a.companyId, driver.id, truck.id, lat, lng, speed, minutesAgo(minutes)],
  );
}
const current = (minutes, { lat = 32.7767, lng = -96.797, speed = 0 } = {}) =>
  ctx.db.query(
    `INSERT INTO current_locations (truck_id, company_id, driver_id, latitude, longitude, speed_mps, gps_timestamp)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (truck_id) DO UPDATE SET latitude = $4, longitude = $5, speed_mps = $6, gps_timestamp = $7`,
    [truck.id, a.companyId, driver.id, lat, lng, speed, minutesAgo(minutes)],
  );
const reset = async () => {
  await ctx.db.query('DELETE FROM driver_checkins');
  await ctx.db.query('DELETE FROM location_history');
  await ctx.db.query('DELETE FROM current_locations');
  pusherCalls.length = 0;
};

before(async () => {
  ctx = await createTestContext({ DRIVER_CHECKIN_IDLE_MINUTES: '30' });
  pusherCalls = [];
  pusher = { enabled: true, send: async (db, userId, msg) => (pusherCalls.push({ userId, msg }), { sent: 1 }) };
  a = await ctx.registerCompany('Watch Freight');
  truck = (await as(a).post('/trucks', { truckNumber: 'W-1' })).body.truck;
  const email = `watch-${crypto.randomBytes(3).toString('hex')}@example.test`;
  driver = (await as(a).post('/drivers', { name: 'Hodan Ali', login: { email, password: randomPassword() } })).body.driver;
  await as(a).post('/assignments', { driverId: driver.id, truckId: truck.id });
  await ctx.db.query(`UPDATE driver_truck_assignments SET start_at = now() - interval '5 hours' WHERE driver_id = $1`, [driver.id]);
});
after(async () => {
  await ctx.db.close();
});

const makeLoad = async (status) => {
  await ctx.db.query(`DELETE FROM loads`);
  await ctx.db.query(
    `INSERT INTO loads (company_id, load_number, load_date, broker, driver_id, truck_id, status) VALUES ($1, 'L-1', current_date, 'Acme', $2, $3, $4)`,
    [a.companyId, driver.id, truck.id, status],
  );
};

test('a driver with a load on the road whose truck stood still is asked "Are you driving?" once', async () => {
  await reset();
  await makeLoad('picked_up');
  for (const m of [50, 40, 30, 20, 10, 1]) await point(m); // same spot for 49 minutes
  await current(1);
  const mailBefore = ctx.mail.length;

  const sent = await run();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].reason, 'stopped');
  assert.equal(ctx.mail.length, mailBefore + 1);
  assert.match(ctx.mail.at(-1).subject, /Are you driving/);
  assert.match(ctx.mail.at(-1).text, /Hodan Ali/);
  assert.match(ctx.mail.at(-1).text, /W-1/);
  assert.equal(pusherCalls.length, 1);
  assert.match(pusherCalls[0].msg.title, /Are you driving/);

  // The administrators see it in the dashboard, and it is in the audit log.
  const note = await ctx.db.query(`SELECT title, message FROM notifications WHERE company_id = $1 AND type = 'DRIVER_CHECKIN'`, [a.companyId]);
  assert.equal(note.rows.length, 1);
  assert.match(note.rows[0].title, /Hodan Ali/);
  assert.equal((await ctx.db.query(`SELECT 1 FROM audit_logs WHERE action = 'AUTO_DRIVER_CHECKIN'`)).rows.length, 1);

  // Not again: the next run (and the one after) sends nothing.
  assert.equal((await run()).length, 0);
  assert.equal(ctx.mail.length, mailBefore + 1);
});

test('no location for a long time also counts, and a moving or just-arrived truck does not', async () => {
  await reset();
  await makeLoad('picked_up');
  await current(45); // last fix 45 minutes ago
  const mailBefore = ctx.mail.length;
  assert.equal((await run()).at(0)?.reason, 'no_signal');
  assert.equal(ctx.mail.length, mailBefore + 1);
  assert.match(ctx.mail.at(-1).subject, /turn on your location/i);

  await reset();
  for (const m of [50, 40, 30, 20, 10, 1]) await point(m, { lat: 32.7767 + (50 - m) * 0.003, speed: 25 }); // driving
  await current(1, { lat: 32.9, speed: 25 });
  assert.equal((await run()).length, 0, 'a moving truck is not asked');

  await reset();
  for (const m of [3, 2, 1]) await point(m); // stopped only 2 minutes
  await current(1);
  assert.equal((await run()).length, 0, 'a short stop is not asked');

  await reset(); // a truck that never sent a location
  assert.equal((await run()).length, 0);
});

test('only drivers who are working are asked', async () => {
  await reset();
  await makeLoad('assigned'); // given a load, not picked up, no trip
  for (const m of [50, 40, 30, 20, 10, 1]) await point(m);
  await current(1);
  assert.equal((await run()).length, 0);

  await makeLoad('picked_up'); // now it is on the road
  assert.equal((await run()).length, 1);
});

test('the check-in stops at 3 a day, and the watch can be switched off', async () => {
  await reset();
  await makeLoad('picked_up');
  for (const m of [50, 40, 30, 20, 10, 1]) await point(m);
  await current(1);
  for (const h of [4, 8, 12]) {
    await ctx.db.query(`INSERT INTO driver_checkins (company_id, driver_id, truck_id, reason, minutes, created_at) VALUES ($1, $2, $3, 'stopped', 40, now() - ($4 || ' hours')::interval)`, [a.companyId, driver.id, truck.id, String(h)]);
  }
  assert.equal((await run()).length, 0, '3 check-ins in 24 hours is the limit');

  const stop = startDriverWatch({ db: ctx.db, config: { ...ctx.config, autoDriverCheckins: false } });
  assert.equal(typeof stop, 'function');
  stop();
});
