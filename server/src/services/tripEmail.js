// When a driver ends a trip, the company's owner and dispatchers get a short report by email.
// Fixed text built from the trip itself (driver, truck, load, times, places, distance, driving time).
// Money is never in it. It runs after the driver's request has been answered and never fails it.
// Switched on in production; set TRIP_END_EMAILS=false to turn it off (or =true to turn it on elsewhere).
const MI = 1609.344;
const stamp = (v) => `${new Date(v).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const clean = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
const place = async (geocoder, lat, lng) => {
  if (lat == null || lng == null) return 'unknown';
  try {
    const p = await geocoder?.reverse(lat, lng);
    if (p) return p;
  } catch {
    /* use the coordinates */
  }
  return `${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)}`;
};

export async function emailTripReport({ db, mailer, geocoder, companyId, trip, companyName }) {
  const { rows } = await db.query(
    `SELECT email FROM users WHERE company_id = $1 AND role IN ('COMPANY_ADMIN', 'DISPATCHER') AND status = 'active' AND blocked_at IS NULL AND email IS NOT NULL`,
    [companyId],
  );
  if (!rows.length) return { sent: 0 };

  const mins = trip.duration_seconds == null ? null : Math.round(trip.duration_seconds / 60);
  const duration = mins == null ? 'n/a' : mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
  const from = await place(geocoder, trip.start_latitude, trip.start_longitude);
  const to = await place(geocoder, trip.end_latitude, trip.end_longitude);
  const lines = [
    `${clean(companyName) || 'Your company'}: a trip has ended.`,
    '',
    `Driver: ${clean(trip.driver_name)}`,
    `Truck: ${clean(trip.truck_number)}`,
    trip.load_number ? `Load: #${clean(trip.load_number)}` : null,
    `From: ${from}`,
    `To: ${to}`,
    `Started: ${stamp(trip.started_at)}`,
    `Ended: ${stamp(trip.ended_at)}`,
    `Driving time: ${duration}`,
    `Distance: ${trip.distance_meters == null ? 'n/a' : `${(trip.distance_meters / MI).toFixed(1)} mi`}`,
    '',
    'Open Trips in your dashboard to see the full route.',
  ].filter((x) => x !== null);

  let sent = 0;
  for (const { email } of rows) {
    const r = await mailer.send({ to: email, subject: `Trip ended: ${clean(trip.driver_name)}, truck ${clean(trip.truck_number)}${trip.load_number ? `, load #${clean(trip.load_number)}` : ''}`, text: lines.join('\n') });
    if (r.sent) sent += 1;
  }
  return { sent };
}
