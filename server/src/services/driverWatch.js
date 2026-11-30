// Asks a driver "Are you driving?" by itself when a load is on the road but the truck does not move.
//
// Every few minutes it looks at each driver who is working (a load picked up, or a trip running):
//   - 'stopped':   the truck has stood still (inside 60 m) for at least DRIVER_CHECKIN_IDLE_MINUTES, or
//   - 'no_signal': the truck has sent no location for that long.
// Then it sends the driver the fixed "Are you driving?" email and phone notification, and tells the company's
// administrators in the dashboard. Limits so nobody is nagged: at most one check-in per driver every 3 hours and 3 a day.
// Only active companies, only drivers with an app login, nothing that can carry money. Switch it off with AUTO_DRIVER_CHECKINS=false.
import { findLastStop } from './stops.js';
import { buildMessage } from './assistantActions.js';
import { notify } from './notifications.js';
import { audit } from './audit.js';

const COOLDOWN_HOURS = 3;
const MAX_PER_DAY = 3;
const EVERY_MS = 5 * 60 * 1000;

export async function runDriverWatch({ db, config, mailer, pusher, now = Date.now() }) {
  const idleMinutes = config.driverCheckinIdleMinutes;
  const idleMs = idleMinutes * 60 * 1000;
  const sent = [];

  const { rows: candidates } = await db.query(
    `SELECT d.id AS driver_id, d.company_id, d.name, d.user_id, u.email, k.id AS truck_id, k.truck_number, comp.name AS company_name
       FROM drivers d
       JOIN companies comp ON comp.id = d.company_id AND comp.status = 'active'
       JOIN users u ON u.id = d.user_id
       JOIN driver_truck_assignments a ON a.driver_id = d.id AND a.active
       JOIN trucks k ON k.id = a.truck_id
      WHERE d.status = 'active'
        AND (EXISTS (SELECT 1 FROM loads l WHERE l.driver_id = d.id AND l.status = 'picked_up')
             OR EXISTS (SELECT 1 FROM trips t WHERE t.driver_id = d.id AND t.status = 'ACTIVE'))
        AND NOT EXISTS (SELECT 1 FROM driver_checkins c WHERE c.driver_id = d.id AND c.created_at > now() - ($1 || ' hours')::interval)
        AND (SELECT count(*) FROM driver_checkins c WHERE c.driver_id = d.id AND c.created_at > now() - interval '24 hours') < $2`,
    [String(COOLDOWN_HOURS), MAX_PER_DAY],
  );

  for (const c of candidates) {
    const last = (await db.query('SELECT gps_timestamp FROM current_locations WHERE truck_id = $1', [c.truck_id])).rows[0];
    const lastMs = last ? new Date(last.gps_timestamp).getTime() : null;
    let reason = null;
    let minutes = 0;
    if (lastMs === null || now - lastMs > idleMs) {
      // A truck that never sent a location is not "stopped"; ask only if it has been working long enough to have sent one.
      if (lastMs === null) continue;
      reason = 'no_signal';
      minutes = (now - lastMs) / 60000;
    } else {
      const { rows } = await db.query(
        `SELECT latitude, longitude, accuracy_meters, gps_timestamp FROM location_history
          WHERE company_id = $1 AND truck_id = $2 AND gps_timestamp >= $3 ORDER BY gps_timestamp LIMIT 2000`,
        [c.company_id, c.truck_id, new Date(now - idleMs - 15 * 60 * 1000)],
      );
      const points = rows.map((r) => ({ latitude: r.latitude, longitude: r.longitude, accuracyMeters: r.accuracy_meters, timeMs: new Date(r.gps_timestamp).getTime() }));
      const stop = findLastStop(points, { minSeconds: idleMinutes * 60 });
      if (!stop?.ongoing) continue;
      reason = 'stopped';
      minutes = stop.durationSeconds / 60;
    }

    // No location at all: ask the driver to turn location on. Standing still: ask "Are you driving?".
    const msg = buildMessage(reason === 'no_signal' ? 'location' : 'checkin', { driverName: c.name, company: c.company_name, truckNumber: c.truck_number, minutes });
    let emailSent = false;
    if (c.email) emailSent = (await mailer.send({ to: c.email, subject: msg.subject, text: msg.text })).sent;
    const push = await pusher.send(db, c.user_id, { title: msg.pushTitle, body: msg.pushBody, data: { type: 'message', kind: 'checkin' } });
    // Remember even if nothing could be delivered: a broken mail setup must not retry every five minutes.
    await db.query(`INSERT INTO driver_checkins (company_id, driver_id, truck_id, reason, minutes) VALUES ($1, $2, $3, $4, $5)`, [c.company_id, c.driver_id, c.truck_id, reason, Math.round(minutes)]);
    await notify(db, {
      companyId: c.company_id,
      type: 'DRIVER_CHECKIN',
      title: reason === 'no_signal' ? `Asked ${c.name} to turn on location` : `Asked ${c.name}: "Are you driving?"`,
      message: `Truck #${c.truck_number} ${reason === 'stopped' ? `has not moved for ${Math.round(minutes)} minutes` : `has sent no location for ${Math.round(minutes)} minutes`} while a load is on the road. ${emailSent || push.sent ? 'The driver was emailed and notified.' : 'The driver could not be reached by email or notification: please call them.'}`,
      severity: 'warning',
    });
    await audit(db, { companyId: c.company_id, actorUserId: null, action: 'AUTO_DRIVER_CHECKIN', details: { driverId: c.driver_id, reason, minutes: Math.round(minutes), emailSent, pushSent: push.sent } });
    sent.push({ driverId: c.driver_id, reason, emailSent, pushSent: push.sent });
  }
  return sent;
}

// Runs the watch every five minutes. Returns a function that stops it. Never throws and never overlaps itself.
export function startDriverWatch(deps) {
  if (!deps.config.autoDriverCheckins) return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const sent = await runDriverWatch(deps);
      if (sent.length) console.log(`[driver-watch] asked ${sent.length} driver(s) "Are you driving?"`);
    } catch (err) {
      console.error('[driver-watch] failed:', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
