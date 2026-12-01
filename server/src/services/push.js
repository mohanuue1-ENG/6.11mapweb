// Reminders to a driver's phone (Expo push service). A message never carries money or passwords.
// Switched on in production by default; set PUSH_NOTIFICATIONS=false to turn it off, or =true to turn it on elsewhere.
export function createPusher(config, { fetchImpl = globalThis.fetch, receiptDelayMs = 20000 } = {}) {
  const enabled = config.pushNotifications ?? config.isProduction;
  const checkReceipts = async (db, ids) => {
    const res = await fetchImpl('https://exp.host/--/api/v2/push/getReceipts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ids }),
    });
    const receipts = (await res.json().catch(() => null))?.data ?? {};
    for (const r of Object.values(receipts)) {
      if (r?.status === 'error') {
        const why = r.details?.error === 'InvalidCredentials' ? ' (the Firebase key for this app is missing or wrong in EAS)' : '';
        console.error(`[push] not delivered: ${r.details?.error ?? ''} ${r.message ?? ''}${why}`.trim());
      }
    }
  };
  return {
    enabled,
    // Sends to every phone the user has signed in on. Never throws: a failed reminder must not fail the request.
    async send(db, userId, { title, body, data = {} }) {
      if (!enabled || !userId) return { sent: 0 };
      try {
        const { rows } = await db.query('SELECT token FROM push_tokens WHERE user_id = $1', [userId]);
        if (!rows.length) return { sent: 0 };
        const res = await fetchImpl('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(rows.map((r) => ({ to: r.token, title, body, data, sound: 'default', priority: 'high', channelId: 'loads', categoryId: data.category })) ),
        });
        const json = await res.json().catch(() => null);
        // A phone that no longer exists is forgotten.
        const tickets = json?.data ?? [];
        const dead = tickets.map((t, i) => (t?.details?.error === 'DeviceNotRegistered' ? rows[i].token : null)).filter(Boolean);
        if (dead.length) await db.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [dead]);
        // Say WHY a notification did not arrive: Expo answers right away for some problems (tickets) and a little later
        // for the rest, like a missing Firebase key for the app (receipts). Both go to the server log.
        for (const t of tickets) if (t?.status === 'error') console.error(`[push] Expo refused: ${t.details?.error ?? ''} ${t.message ?? ''}`.trim());
        const ids = tickets.filter((t) => t?.status === 'ok' && t.id).map((t) => t.id);
        if (ids.length) {
          const timer = setTimeout(() => checkReceipts(db, ids).catch((err) => console.error('[push] receipts failed:', err.message)), receiptDelayMs);
          timer.unref?.();
        }
        return { sent: rows.length };
      } catch (err) {
        console.error('[push] could not send:', err.message);
        return { sent: 0 };
      }
    },
  };
}
