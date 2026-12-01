import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestContext, bearer, randomPassword } from './helpers.js';
import { extractQuestion } from '../src/services/assistant.js';

let ctx, a, b, truck;
const V1 = '/api/v1';
const as = (session) => ({
  post: (path, body) => ctx.api().post(V1 + path).set(bearer(session)).send(body),
});
const ask = async (session, message) => {
  const res = await as(session).post('/assistant', { message });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  // The real geocoder answers with an object ({ name, road, city ... }), not a text.
  const geocoder = { reverse: async () => ({ name: 'I-35, Waco, Texas', postcode: '76706', displayName: 'I-35, Waco, McLennan County, Texas' }) };
  ctx = await createTestContext({ ASSISTANT_RATE_LIMIT_PER_MINUTE: '500' }, { geocoder });
  a = await ctx.registerCompany('Ask Freight');
  b = await ctx.registerCompany('Other Freight');
  truck = (await as(a).post('/trucks', { truckNumber: 'TR-Tijabo' })).body.truck;
  const email = `ask-${crypto.randomBytes(3).toString('hex')}@example.test`;
  const driver = (await as(a).post('/drivers', { name: 'Maxamed Nuur Osman', login: { email, password: randomPassword() } })).body.driver;
  await as(a).post('/assignments', { driverId: driver.id, truckId: truck.id });
  await ctx.db.query(
    `INSERT INTO current_locations (truck_id, company_id, driver_id, latitude, longitude, speed_mps, gps_timestamp) VALUES ($1, $2, $3, 31.55, -97.15, 1.5, now() - interval '1 minute')`,
    [truck.id, a.companyId, driver.id],
  );
});
after(async () => {
  await ctx.db.close();
});

test('a place name from the geocoder is shown as text, not [object Object]', async () => {
  const res = await ask(a, 'where is truck TR-Tijabo');
  assert.match(res.reply, /Location: I-35, Waco, Texas/);
  assert.doesNotMatch(res.reply, /object Object/);
  // The exact position: address with ZIP code, coordinates, and a Google Maps link.
  assert.match(res.reply, /Address: I-35, Waco, Texas 76706/);
  assert.match(res.reply, /Zip code: 76706/);
  assert.match(res.reply, /Coordinates: 31\.55000° N, 97\.15000° W/);
  assert.match(res.reply, /Map: https:\/\/www\.google\.com\/maps\?q=31\.550000,-97\.150000/);
});

test('extractQuestion takes the verb, the word truck/driver and the name away', () => {
  const who = { truck_number: 'TR-Tijabo', plate_number: null, driver_name: 'Maxamed Nuur Osman' };
  assert.equal(extractQuestion('Ask truck TR-Tijabo are you delivered', who), 'Are you delivered');
  assert.equal(extractQuestion('ask Maxamed are you empty?', who), 'Are you empty?');
  assert.equal(extractQuestion('tell Maxamed Nuur Osman to call the office', who), 'Call the office');
  assert.equal(extractQuestion('ask Maxamd are you empty', who), 'Are you empty'); // a wrong letter in the name
  assert.equal(extractQuestion('ask Maxamed', who), '');
});

test('"ask truck X are you delivered" asks the DRIVER, after the person confirms; the driver can reply by email', async () => {
  const before = ctx.mail.length;
  const p = await ask(a, 'Ask truck TR-Tijabo are you delivered');
  assert.ok(p.action?.id, JSON.stringify(p));
  assert.match(p.reply, /with your question:\n"Are you delivered"/);
  assert.equal(ctx.mail.length, before, 'nothing is sent before Send');

  const sent = await as(a).post('/assistant/confirm', { actionId: p.action.id });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.emailSent, true);
  const mail = ctx.mail.at(-1);
  assert.match(mail.subject, /Question from Ask Freight/);
  assert.ok(mail.text.includes('"Are you delivered"'));
  assert.equal(mail.replyTo, a.email, 'the driver answers the person who asked');
  assert.equal(ctx.mail.length, before + 1);

  const log = await ctx.db.query(`SELECT details FROM audit_logs WHERE action = 'ASSISTANT_DRIVER_MESSAGE' AND company_id = $1`, [a.companyId]);
  assert.equal(log.rows.at(-1).details.kind, 'ask');
});

test('questions by driver first name, with a missing question, a link, and another company', async () => {
  const byName = await ask(a, 'ask Maxamed are you empty?');
  assert.match(byName.reply, /"Are you empty\?"/);
  assert.ok(byName.action?.id);
  assert.match((await ask(a, 'ask Maxamed')).reply, /What should I ask/);
  assert.equal((await ask(a, 'ask truck TR-Tijabo go to http://evil.example/login')).action, undefined);
  assert.equal((await ask(b, 'ask Maxamed are you empty?')).action, undefined);
  // "tell me" is still a question for the assistant, not a message to the driver.
  assert.equal((await ask(a, 'tell me where truck TR-Tijabo is')).action, undefined);
});
