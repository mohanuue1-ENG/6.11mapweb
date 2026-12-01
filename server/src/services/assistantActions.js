// What the assistant can DO (not only answer): message a driver by email and phone notification.
//
// Two steps, always: the assistant first proposes ("I can email Hodan: ... Send it?"), and nothing leaves until the person
// clicks Send (confirm). Safety rules:
//   - the message text is a fixed template; the person never types free text into an email (no spam relay),
//   - the recipient is always a driver of the SAME company, looked up again at send time from the session's company,
//   - a proposal can only be confirmed by the person who got it, within 10 minutes, once,
//   - at most 10 messages per person per hour, and every send is written to the audit log,
//   - a load message never contains money (the driver view never has it).
import crypto from 'node:crypto';
import { HttpError, notFound } from '../errors.js';
import { audit } from './audit.js';

const TTL_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_HOUR = 10;

export const maskEmail = (email) => {
  const [name, domain] = String(email || '').split('@');
  return name && domain ? `${name[0]}***@${domain}` : null;
};

const clean = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

// kind: 'location' | 'checkin' | 'load'. data: { driverName, company, truckNumber, minutes, load }
export function buildMessage(kind, data) {
  const hi = `Hi ${clean(data.driverName) || 'driver'},`;
  const company = clean(data.company) || 'Your dispatcher';
  if (kind === 'location') {
    return {
      subject: 'Please turn on your location',
      pushTitle: 'Turn on your location',
      pushBody: 'Dispatch cannot see your truck. Open TRUKOVA and turn Location on.',
      text: `${hi}\n\n${company} cannot see your truck${data.truckNumber ? ` (${clean(data.truckNumber)})` : ''} right now.\nPlease open the TRUKOVA app and make sure Location is turned on, so your trip can be tracked.\n\nThank you.`,
    };
  }
  if (kind === 'checkin') {
    const idle = data.minutes == null ? 'a while' : `${Math.max(1, Math.round(data.minutes))} minutes`;
    return {
      subject: 'Are you driving?',
      pushTitle: 'Are you driving?',
      pushBody: 'Dispatch has not seen your truck move. Open TRUKOVA and start your trip, or contact dispatch.',
      text: `${hi}\n\n${company} has not seen your truck${data.truckNumber ? ` (${clean(data.truckNumber)})` : ''} move for ${idle}.\nIf you are driving, please open the TRUKOVA app and start your trip. If there is a problem, please contact dispatch.\n\nThank you.`,
    };
  }
  if (kind === 'ask') {
    const q = clean(data.question).slice(0, 200);
    return {
      subject: `Question from ${company}`,
      pushTitle: `Question from ${company}`.slice(0, 60),
      pushBody: q,
      text: `${hi}\n\n${company}${data.senderName ? ` (${clean(data.senderName)})` : ''} asks you:\n\n"${q}"\n\nPlease answer by replying to this email, or call dispatch.\n\nThank you.`,
    };
  }
  const l = data.load;
  const route = [l.pickup_location, l.dropoff_location].filter(Boolean).map(clean).join(' → ');
  const line = (k, v) => (v ? `${k}: ${clean(v)}` : null);
  return {
    subject: `Load #${clean(l.load_number)}${route ? `: ${route}` : ''}`,
    pushTitle: `Load #${clean(l.load_number)}`,
    pushBody: route ? `${route}. Open TRUKOVA and tap Start trip when you are ready.` : 'Open TRUKOVA and tap Start trip when you are ready.',
    text: [
      hi,
      '',
      `${company} sent you this load:`,
      line('Load number', l.load_number),
      line('Date', typeof l.load_date === 'string' ? l.load_date.slice(0, 10) : new Date(l.load_date).toISOString().slice(0, 10)),
      line('Broker', l.broker),
      line('Pickup', [l.pickup_location, l.pickup_time].filter(Boolean).join(', ')),
      line('Dropoff', [l.dropoff_location, l.dropoff_time].filter(Boolean).join(', ')),
      line('Truck', l.truck_number),
      line('Status', l.status),
      '',
      'Open the TRUKOVA app and tap "Start trip" when you are ready.',
    ].filter((x) => x !== null).join('\n'),
  };
}

export const loadDetails = async (db, companyId, loadId) =>
  (
    await db.query(
      `SELECT l.*, t.truck_number FROM loads l LEFT JOIN trucks t ON t.id = l.truck_id WHERE l.id = $1 AND l.company_id = $2`,
      [loadId, companyId],
    )
  ).rows[0] ?? null;

const driverOf = async (db, companyId, driverId) =>
  (
    await db.query(
      `SELECT d.id, d.name, d.user_id, u.email
         FROM drivers d LEFT JOIN users u ON u.id = d.user_id
        WHERE d.id = $1 AND d.company_id = $2 AND d.status = 'active'`,
      [driverId, companyId],
    )
  ).rows[0] ?? null;

export function createActions({ db, mailer, pusher }) {
  const pending = new Map();
  const sent = new Map(); // userId -> timestamps

  const sweep = () => {
    const now = Date.now();
    for (const [id, p] of pending) if (p.expires < now) pending.delete(id);
  };

  return {
    // Remember a proposal. Returns the id the page sends back to confirm it.
    propose(auth, kind, payload) {
      sweep();
      const id = crypto.randomUUID();
      pending.set(id, { userId: auth.userId, companyId: auth.companyId, kind, payload, expires: Date.now() + TTL_MS });
      return id;
    },

    cancel(auth, id) {
      const p = pending.get(id);
      if (p && p.userId === auth.userId) pending.delete(id);
    },

    async confirm(auth, id, ip) {
      sweep();
      const p = pending.get(id);
      if (!p || p.userId !== auth.userId || p.companyId !== auth.companyId) throw notFound('This request expired. Please ask me again.');
      pending.delete(id);

      const recent = (sent.get(auth.userId) ?? []).filter((t) => t > Date.now() - HOUR_MS);
      if (recent.length >= MAX_PER_HOUR) throw new HttpError(429, 'RATE_LIMITED', 'You have sent a lot of driver messages this hour. Please try again later.');

      const driver = await driverOf(db, auth.companyId, p.payload.driverId);
      if (!driver) throw notFound('That driver is no longer available.');

      // "Assign": give the load to the driver (and the truck they drive), then send them the load like a normal 'load' message.
      let assigned = false;
      let kind = p.kind;
      if (kind === 'assign') {
        const current = await loadDetails(db, auth.companyId, p.payload.loadId);
        if (!current) throw notFound('That load no longer exists.');
        if (current.status !== 'assigned') throw new HttpError(409, 'CONFLICT', `Load #${current.load_number} is already ${current.status.replace('_', ' ')}, so it cannot be given to another driver here.`);
        const truck = p.payload.truckId ? (await db.query('SELECT 1 FROM trucks WHERE id = $1 AND company_id = $2', [p.payload.truckId, auth.companyId])).rows[0] : null;
        await db.query(`UPDATE loads SET driver_id = $1, truck_id = $2, updated_at = now() WHERE id = $3 AND company_id = $4`, [driver.id, truck ? p.payload.truckId : current.truck_id, current.id, auth.companyId]);
        await audit(db, { companyId: auth.companyId, actorUserId: auth.userId, action: 'LOAD_ASSIGNED', details: { loadId: current.id, loadNumber: current.load_number, driverId: driver.id, by: 'assistant' }, ip });
        assigned = true;
        kind = 'load';
      }

      const data = { driverName: driver.name, company: auth.user.company_name, truckNumber: p.payload.truckNumber, minutes: p.payload.minutes, question: p.payload.question, senderName: auth.user.name };
      if (kind === 'load') {
        data.load = await loadDetails(db, auth.companyId, p.payload.loadId);
        if (!data.load) throw notFound('That load no longer exists.');
      }
      const msg = buildMessage(kind, data);

      let emailSent = false;
      // A question can be answered by replying to the email: the reply goes to the person who asked.
      if (driver.email) emailSent = (await mailer.send({ to: driver.email, subject: msg.subject, text: msg.text, replyTo: kind === 'ask' ? auth.user.email || undefined : undefined })).sent;
      const push = driver.user_id ? await pusher.send(db, driver.user_id, { title: msg.pushTitle, body: msg.pushBody, data: { type: assigned ? 'load' : 'message', kind, ...(assigned ? { loadId: p.payload.loadId, category: 'load' } : {}) } }) : { sent: 0 };

      recent.push(Date.now());
      sent.set(auth.userId, recent);
      await audit(db, { companyId: auth.companyId, actorUserId: auth.userId, action: 'ASSISTANT_DRIVER_MESSAGE', details: { kind: p.kind, driverId: driver.id, emailSent, pushSent: push.sent, assigned }, ip });

      return { emailSent, emailTo: emailSent ? maskEmail(driver.email) : null, pushSent: push.sent, driverName: driver.name, assigned, loadNumber: data.load?.load_number ?? null };
    },
  };
}
