// The dashboard assistant. It costs nothing to run: no AI service, only rules (keywords) and the company's own data.
//
// It does two jobs:
//   1. Help: how to do things in the dashboard (add a truck, assign a driver, loads, billing ...), with a link to the page.
//   2. Tracking: "where is truck 5?", "how many trucks are moving?", "who is offline?", answered from the live data.
//
// Safety: every query is limited to req.auth.companyId (the session's company, never something the user typed).
// The text the user types is only compared with words; it is never put into SQL.
// It always answers in English.
import { productsOf } from './plans.js';
import { buildMessage, maskEmail } from './assistantActions.js';

// Loads belong to Loadova: same rule as the /loads routes.
const loadovaOn = (auth, config) => !config?.requireSubscription || auth.role === 'SUPER_ADMIN' || productsOf(auth.user.sub_product).includes('loadova');

const OFFLINE_AFTER_MS = 15 * 60 * 1000;
const MOVING_FROM_MPS = 2 / 2.23694; // 2 mph, the same rule as the dashboard
const MPS_TO_MPH = 2.23694;

// ---------------------------------------------------------------- text helpers
export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const SOMALI_MARKERS = [
  'waa', 'xagee', 'xaggee', 'sidee', 'maxay', 'maxaa', 'gaari', 'gaadhi', 'gaadhiga', 'gaariga', 'gaadiid', 'gaadiidka', 'baabuur', 'darawal', 'darawalka',
  'ka', 'ku', 'iga', 'ii', 'imisa', 'immisa', 'socda', 'taagan', 'maanta', 'fadlan', 'iisii', 'muuji', 'tus', 'dar', 'kudar', 'abuur', 'mahadsanid',
  'salaan', 'nabad', 'shirkad', 'lacag', 'bixi', 'xiriir', 'jooga', 'yaa', 'miyaa', 'maya', 'haa', 'cusub', 'liiska', 'ma', 'aan', 'rabaa', 'rabo',
];
export function detectLang(text) {
  const tokens = normalize(text).split(' ');
  const hits = tokens.filter((t) => SOMALI_MARKERS.includes(t)).length;
  return hits >= 1 ? 'so' : 'en';
}

const has = (tokens, norm, key) => {
  if (key.includes(' ')) return ` ${norm} `.includes(` ${key} `);
  if (key.endsWith('*')) {
    const stem = key.slice(0, -1);
    return tokens.some((t) => t.startsWith(stem));
  }
  return tokens.includes(key);
};
const countHits = (tokens, norm, keys) => keys.filter((k) => has(tokens, norm, k)).length;

const ago = (ms, lang) => {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return lang === 'so' ? 'hadda' : 'just now';
  if (m < 60) return lang === 'so' ? `${m} daqiiqo kahor` : `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return lang === 'so' ? `${h} saac kahor` : `${h} h ago`;
  const d = Math.round(h / 24);
  return lang === 'so' ? `${d} maalmood kahor` : `${d} days ago`;
};

// ---------------------------------------------------------------- word groups
const W = {
  add: ['ku dar', 'kudar', 'dar*', 'add', 'create', 'abuur*', 'diiwaangeli*', 'register', 'new', 'cusub', 'samee*', 'furo', 'start'],
  truck: ['gaari*', 'gaadh*', 'gaadiid*', 'baabuur*', 'truck*', 'vehic*', 'lorry', 'lori*'],
  driver: ['darawal*', 'driver*', 'sawaq*'],
  how: ['sidee', 'how', 'maxay', 'maxaa', 'what', 'ma', 'help', 'caawin', 'caawimo', 'tilmaan*'],
};

// ---------------------------------------------------------------- help topics
// need: every group must match at least once. keys: any of them adds to the score. roles: who sees it.
const COMPANY = ['COMPANY_ADMIN', 'DISPATCHER'];
const TOPICS = [
  {
    id: 'add-truck', roles: COMPANY, need: [W.add, W.truck], not: ['assign*', 'ku xir*', 'xir'],
    link: { to: '/company/trucks', so: 'Fur Trucks', en: 'Open Trucks' },
    so: 'Gaari cusub ku dar: fur **Trucks** → riix **Add truck** → geli lambarka gaariga (iyo plate-ka) → Save.',
    en: 'To add a truck: open **Trucks** → click **Add truck** → enter the truck number (and plate) → Save.',
  },
  {
    id: 'add-driver', roles: COMPANY, need: [W.add, W.driver],
    link: { to: '/company/drivers', so: 'Fur Drivers', en: 'Open Drivers' },
    so: 'Darawal cusub ku dar: fur **Drivers** → **Add driver** → magaca, taleefanka iyo email/password-ka uu ku gelayo app-ka → Save. Kadib ku xir gaari.',
    en: 'To add a driver: open **Drivers** → **Add driver** → name, phone and the email/password for the app → Save. Then assign a truck.',
  },
  {
    id: 'assign', roles: COMPANY, need: [['assign*', 'ku xir*', 'xir', 'ku bixi', 'bixi', 'gaarsii', 'connect', 'link', 'ku dhex dar', 'ku jira'], [...W.truck, ...W.driver]],
    link: { to: '/company/trucks', so: 'Fur Trucks', en: 'Open Trucks' },
    so: 'Darawal ku xir gaari: fur **Trucks** → gaariga dooro → **Assign Driver** → dooro darawalka. Hal darawal = hal gaari mar kasta.',
    en: 'To assign a driver to a truck: open **Trucks** → pick the truck → **Assign Driver** → choose the driver. One driver per truck at a time.',
  },
  {
    id: 'live', roles: COMPANY, need: [['live*', 'map*', 'khariidad*', 'khariid*', 'tracking', 'raad*', 'goobta', 'meesha', 'arag*', 'see']],
    link: { to: '/company/live-tracking', so: 'Fur Live Tracking', en: 'Open Live Tracking' },
    so: '**Live Tracking** wuxuu khariidadda ku tusaa meesha gaari kasta ku yaal hadda, xawaaraha iyo wakhtiga ugu dambeeyay. Gaari riix si aad u aragto faahfaahinta.',
    en: '**Live Tracking** shows every truck on the map right now, with speed and last update. Click a truck for details.',
  },
  {
    id: 'history', roles: COMPANY, need: [['history*', 'taariikh*', 'hore*', 'route*', 'jid*', 'dhaqdhaqaaq*', 'maalmihii']],
    link: { to: '/company/gps-history', so: 'Fur GPS History', en: 'Open GPS History' },
    so: '**GPS History** wuxuu ku tusaa meelihii gaari maray. Dooro gaariga iyo wakhtiga (laga bilaabo – ilaa).',
    en: '**GPS History** shows where a truck has been. Choose the truck and the time range (from – to).',
  },
  {
    id: 'trips', roles: COMPANY, need: [['trip*', 'safar*', 'socdaal*']],
    link: { to: '/company/trips', so: 'Fur Trips', en: 'Open Trips' },
    so: 'Safarka waxaa bilaaba darawalka app-ka ("Start trip"). Halkan **Trips** ku arag safar kasta, jidkiisa iyo masaafada.',
    en: 'The driver starts a trip in the app ("Start trip"). In **Trips** you see every trip, its route and distance.',
  },
  {
    id: 'reports', roles: COMPANY, need: [['report*', 'warbixin*', 'warbixi*', 'masaafo*', 'distance', 'export', 'csv']],
    link: { to: '/company/reports', so: 'Fur Reports', en: 'Open Reports' },
    so: '**Reports** wuxuu muujiyaa safarrada, masaafada iyo wakhtiga wadista ee xilli la doortay.',
    en: '**Reports** shows trips, distance and driving time for a period you choose.',
  },
  {
    id: 'notifications', roles: COMPANY, need: [['notif*', 'digniin*', 'ogeysiis*', 'alert*', 'bell']],
    link: { to: '/company/notifications', so: 'Fur Notifications', en: 'Open Notifications' },
    so: '**Notifications** waxay ku ogeysiisaa marka gaari dheer taagan yahay ama xaalad muhiim ah dhacdo.',
    en: '**Notifications** tells you when a truck has been stopped for long or something important happens.',
  },
  {
    id: 'loads', roles: COMPANY, need: [['load*', 'rarka', 'raro', 'dispatch']],
    link: { to: '/company/loads', so: 'Fur Loads', en: 'Open Loads' },
    so: '**Loads** (Loadova): riix **New load** → broker, pickup iyo dropoff → dooro darawal iyo gaari → Save. Darawalku wuxuu app-ka ku arkaa wuuna cusboonaysiiyaa ("Picked up", "Delivered").',
    en: '**Loads** (Loadova): click **New load** → broker, pickup and dropoff → choose a driver and truck → Save. The driver sees it in the app and updates it ("Picked up", "Delivered").',
  },
  {
    id: 'fuel', roles: COMPANY, need: [['fuel*', 'shidaal*', 'gaas', 'diesel', 'saliid*']],
    link: { to: '/company/fuel', so: 'Fur Fuel', en: 'Open Fuel' },
    so: '**Fuel**: riix **Add fuel** → gaariga, galoonka iyo qiimaha geli → Save. Waxaad ku aragtaa kharashka shidaalka.',
    en: '**Fuel**: click **Add fuel** → enter the truck, gallons and price → Save. You can see fuel spending there.',
  },
  {
    id: 'team', roles: ['COMPANY_ADMIN'], need: [['team', 'dispatcher*', 'koox*', 'shaqaale*', 'staff', 'user*', 'isticmaale*']],
    link: { to: '/company/team', so: 'Fur Team', en: 'Open Team' },
    so: '**Team**: riix **Add dispatcher** si aad ugu darto qof dispatcher ah. Waad ka beddeli kartaa xogtiisa ama xidhi kartaa.',
    en: '**Team**: click **Add dispatcher** to add a dispatcher. You can edit or disable them later.',
  },
  {
    id: 'billing', roles: ['COMPANY_ADMIN'], need: [['bill*', 'payment*', 'pay', 'plan*', 'qorshe*', 'lacag*', 'card', 'kaarka', 'subscription*', 'invoice*', 'qiimo*', 'qiimaha', 'price*', 'renew*']],
    link: { to: '/company/profile', so: 'Fur Company & Plan', en: 'Open Company & Plan' },
    so: 'Qorshahaaga iyo lacagta: fur **Company & Plan**. Halkaas waxaad ka beddeli kartaa kaarka ("Update payment"). Haddii lacag-bixintu fashilanto, dashboard-ku wuxuu furan yahay 7 maalmood.',
    en: 'Your plan and payment: open **Company & Plan**. You can update the card there ("Update payment"). If a payment fails, the dashboard stays open for 7 days.',
  },
  {
    id: 'password', roles: [...COMPANY, 'SUPER_ADMIN'], need: [['password*', 'furaha', 'sirta', 'erayga sirta', 'beddel*', 'change']], not: ['lacag'],
    link: null,
    so: 'Password beddel: riix magacaaga (kore midig) → **Change password**. Haddii aad is-illowday, bogga login-ka ku riix **Forgot password**.',
    en: 'To change your password: click your name (top right) → **Change password**. If you forgot it, use **Forgot password** on the login page.',
  },
  {
    id: 'blocked', roles: [...COMPANY, 'SUPER_ADMIN'], need: [['block*', 'xidhan', 'xiran', 'locked', 'suspend*', 'login', 'gal*', 'galin'], ['account*', 'akoon*', 'my', 'kayga', 'login', 'sign', 'gali*', 'galin', 'awoodi*', 'karo*']],
    not: ['compan*', 'shirkad*', 'user*', 'isticmaale*'],
    link: null,
    so: 'Account-ku wuxuu is-xidhaa 10 password khaldan ka dib. Ka codso xiritaanka in la furo adigoo la xiriiraya taageerada (Contact), ama Super Admin ayaa furi kara.',
    en: 'An account locks itself after 10 wrong passwords. Contact support, or ask the Super Admin to unlock it.',
  },
  {
    id: 'app', roles: COMPANY, need: [['app', 'apk', 'mobile', 'taleefan*', 'phone', 'android', 'iphone']],
    link: null,
    so: 'Darawalku wuxuu isticmaalaa app-ka **TRUKOVA** (email/password-ka aad u samaysay). Marka uu "Start trip" riixo, gaariga ayaa la raacaa.',
    en: 'Drivers use the **TRUKOVA** app (with the email/password you created). When they press "Start trip", the truck is tracked.',
  },
  // ---- Super Admin
  {
    id: 'sa-companies', roles: ['SUPER_ADMIN'], need: [['compan*', 'shirkad*']],
    link: { to: '/superadmin/companies', so: 'Fur Companies', en: 'Open Companies' },
    so: '**Companies**: halkan ka arag shirkad kasta, xaaladdeeda, qorshaheeda; waad xidhi/furi kartaa.',
    en: '**Companies**: see every company, its status and plan; you can block or open it.',
  },
  {
    id: 'sa-requests', roles: ['SUPER_ADMIN'], need: [['request*', 'codsi*', 'codsiyo*', 'approve*', 'ogolaan*']],
    link: { to: '/superadmin/requests', so: 'Fur Requests', en: 'Open Requests' },
    so: '**Requests**: codsiyada cusub ee gelitaanka. Ogolow ama diid; code-ka ayaa lagu diraa email.',
    en: '**Requests**: new access requests. Approve or reject; a code is emailed.',
  },
  {
    id: 'sa-payments', roles: ['SUPER_ADMIN'], need: [['payment*', 'lacag*', 'pay', 'revenue', 'dakhli*']],
    link: { to: '/superadmin/payments', so: 'Fur Payments', en: 'Open Payments' },
    so: '**Payments**: lacagaha shirkadaha ee la bixiyay iyo kuwa fashilmay.',
    en: '**Payments**: the payments companies made, and the ones that failed.',
  },
  {
    id: 'sa-plans', roles: ['SUPER_ADMIN'], need: [['plan*', 'qorshe*', 'qiimo*', 'price*']],
    link: { to: '/superadmin/plans', so: 'Fur Plans', en: 'Open Plans' },
    so: '**Plans**: samee ama beddel qorshayaasha (Trackova, Loadova, Both) iyo qiimahooda.',
    en: '**Plans**: create or change the plans (Trackova, Loadova, Both) and their prices.',
  },
  {
    id: 'sa-users', roles: ['SUPER_ADMIN'], need: [['user*', 'isticmaale*', 'block*', 'edit*']],
    link: { to: '/superadmin/users', so: 'Fur Users', en: 'Open Users' },
    so: '**Users**: raadi qof kasta, edit garee, ama block/open garee.',
    en: '**Users**: find any person, edit, or block/open them.',
  },
  {
    id: 'sa-audit', roles: ['SUPER_ADMIN'], need: [['audit*', 'security*', 'amni*', 'risk*', 'khatar*', 'logs', 'log']],
    link: { to: '/superadmin/audit-logs', so: 'Fur Security & Audit', en: 'Open Security & Audit' },
    so: '**Security & Audit**: dhacdooyinka, heerarka khatarta (high/low), accounts xidhan iyo IP-yada shaki leh.',
    en: '**Security & Audit**: events, risk levels (high/low), blocked accounts and suspicious IPs.',
  },
];

function pickTopic(tokens, norm, role) {
  let best = null;
  let bestScore = 0;
  for (const t of TOPICS) {
    if (!t.roles.includes(role)) continue;
    if (t.not && countHits(tokens, norm, t.not) > 0) continue;
    if (!t.need.every((group) => countHits(tokens, norm, group) > 0)) continue;
    const score = t.need.reduce((s, g) => s + countHits(tokens, norm, g), 0);
    if (score > bestScore) {
      best = t;
      bestScore = score;
    }
  }
  return best;
}

// ---------------------------------------------------------------- tracking
async function fleetRows(db, companyId) {
  const { rows } = await db.query(
    `SELECT t.id, t.truck_number, t.plate_number, t.status, d.name AS driver_name, d.id AS driver_id, d.user_id AS driver_user_id, u.email AS driver_email,
            c.latitude, c.longitude, c.speed_mps, c.gps_timestamp
       FROM trucks t
       LEFT JOIN current_locations c ON c.truck_id = t.id
       LEFT JOIN driver_truck_assignments a ON a.truck_id = t.id AND a.active
       LEFT JOIN drivers d ON d.id = a.driver_id
       LEFT JOIN users u ON u.id = d.user_id
      WHERE t.company_id = $1 AND t.status <> 'inactive'
      ORDER BY t.truck_number`,
    [companyId],
  );
  const now = Date.now();
  return rows.map((r) => {
    const at = r.gps_timestamp ? new Date(r.gps_timestamp).getTime() : null;
    let state = 'none';
    if (at !== null) {
      if (now - at > OFFLINE_AFTER_MS) state = 'offline';
      else state = (r.speed_mps ?? 0) >= MOVING_FROM_MPS ? 'moving' : 'stopped';
    }
    return { ...r, state, ageMs: at === null ? null : now - at };
  });
}

const compact = (s) => normalize(s).replace(/ /g, '');
// "Cari" for "Cali": one wrong letter in a name of 4+ letters still finds the driver.
const oneOff = (a, b) => {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
};
const digitsOnly = (s) => {
  const m = /^\D*0*(\d+)\D*$/.exec(String(s ?? ''));
  return m ? m[1] : null;
};

// Which trucks does the message talk about? By truck number, plate, driver name, or a bare number ("gaari 5").
function findTrucks(rows, tokens, norm) {
  const padded = ` ${norm} `;
  const exact = new Set();
  const loose = new Set();
  for (const r of rows) {
    for (const key of [r.truck_number, r.plate_number]) {
      const n = normalize(key);
      if (n && padded.includes(` ${n} `)) exact.add(r.id);
      const c = compact(key);
      if (c.length >= 2 && tokens.includes(c)) exact.add(r.id);
    }
    const name = normalize(r.driver_name);
    if (name) {
      const parts = name.split(' ').filter((p) => p.length >= 3);
      if (padded.includes(` ${name} `) || (parts.length && parts.some((p) => tokens.includes(p) || tokens.some((t) => oneOff(t, p))))) exact.add(r.id);
    }
    const dg = digitsOnly(r.truck_number);
    if (dg && tokens.some((t) => /^\d+$/.test(t) && String(Number(t)) === dg)) loose.add(r.id);
  }
  const ids = exact.size ? exact : loose;
  return rows.filter((r) => ids.has(r.id));
}

const stateWord = (state, lang) => ({
  moving: lang === 'so' ? 'wuu socdaa' : 'is moving',
  stopped: lang === 'so' ? 'wuu taagan yahay' : 'is stopped',
  offline: lang === 'so' ? 'xiriir ma laha (offline)' : 'is offline',
  none: lang === 'so' ? 'weli ma soo diray goob' : 'has not sent a location yet',
}[state]);

const label = (r) => `${r.truck_number}${r.driver_name ? ` (${r.driver_name})` : ''}`;
const list = (rows, max = 10) => {
  const shown = rows.slice(0, max).map(label).join(', ');
  return rows.length > max ? `${shown} +${rows.length - max}` : shown;
};

async function describeTruck(r, lang, geocoder) {
  let place = null;
  let zip = null;
  if (r.latitude != null && r.state !== 'none') {
    try {
      const found = await geocoder?.reverse(r.latitude, r.longitude);
      place = nameOfPlace(found);
      zip = (found && typeof found === 'object' && found.postcode) || null;
    } catch {
      place = null;
    }
  }
  const head = lang === 'so' ? `Gaari **${label(r)}** ${stateWord(r.state, lang)}.` : `Truck **${label(r)}** ${stateWord(r.state, lang)}.`;
  if (r.state === 'none') return head;
  const mph = Math.round((r.speed_mps ?? 0) * MPS_TO_MPH);
  const kmh = Math.round((r.speed_mps ?? 0) * 3.6);
  const where = place || `${Number(r.latitude).toFixed(4)}, ${Number(r.longitude).toFixed(4)}`;
  // The exact position: the address with its ZIP code, the coordinates, and a link that opens it in Google Maps.
  const lat = Number(r.latitude);
  const lng = Number(r.longitude);
  const exact = [
    place ? `Address: ${place}${zip ? ` ${zip}` : ''}` : null,
    zip ? `Zip code: ${zip}` : null,
    `Coordinates: ${Math.abs(lat).toFixed(5)}° ${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lng).toFixed(5)}° ${lng >= 0 ? 'E' : 'W'}`,
    `Map: https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`,
  ].filter(Boolean);
  return lang === 'so'
    ? `${head}\nMeesha: ${where}\nXawaaraha: ${mph} mph (${kmh} km/h)\nCusboonaysiin: ${ago(r.ageMs, lang)}`
    : `${head}\nLocation: ${where}\nSpeed: ${mph} mph (${kmh} km/h)\nLast update: ${ago(r.ageMs, lang)}\n${exact.join('\n')}`;
}

// ---------------------------------------------------------------- routes and reports
const HOUR = 3600000;
const DAY = 24 * HOUR;
const MI = 1609.344;
const stamp = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const miles = (m) => `${(Number(m || 0) / MI).toFixed(1)} mi`;
const hours = (s) => {
  const mins = Math.round(Number(s || 0) / 60);
  return mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
};

// "yesterday", "today", "this week", "last 14 days", "this month". Times are rolling windows, shown in UTC.
export function parsePeriod(norm, defaultDays, now = Date.now()) {
  if (/\b(yesterday|shalay)\b/.test(norm)) return { from: now - 2 * DAY, to: now - DAY, label: 'yesterday (24 to 48 hours ago)' };
  const m = /\b(\d{1,3}) days?\b/.exec(norm);
  if (m) {
    const n = Math.min(90, Math.max(1, Number(m[1])));
    return { from: now - n * DAY, to: now, label: `the last ${n} day${n === 1 ? '' : 's'}` };
  }
  if (/\b(week|weekly|toddobaad)\b/.test(norm)) return { from: now - 7 * DAY, to: now, label: 'the last 7 days' };
  if (/\b(month|monthly|bil)\b/.test(norm)) return { from: now - 30 * DAY, to: now, label: 'the last 30 days' };
  if (/\b(today|maanta|now)\b/.test(norm)) return { from: now - DAY, to: now, label: 'the last 24 hours' };
  return { from: now - defaultDays * DAY, to: now, label: defaultDays === 1 ? 'the last 24 hours' : `the last ${defaultDays} days` };
}

// The geocoder answers with an object ({ name, road, city, ... }); a text is also accepted.
const nameOfPlace = (p) => (!p ? null : typeof p === 'string' ? p : p.name || p.displayName || null);

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// "ask Hodan are you delivered" -> "Are you delivered". Removes the verb, the word truck/driver and the name or number used.
export function extractQuestion(text, who) {
  let t = String(text ?? '').trim();
  t = t.replace(/^(please\s+)?(ask|tell|message|text|email|mail|notify|remind|warn|send)\s+/i, '');
  t = t.replace(/^(the\s+)?(truck|driver|gaari|darawal)\s+/i, '');
  const candidates = [who.truck_number, who.plate_number, who.driver_name, ...String(who.driver_name ?? '').split(/\s+/)]
    .filter((x) => x && String(x).length >= 2)
    .sort((a, b) => String(b).length - String(a).length);
  let removed = false;
  for (const c of candidates) {
    const re = new RegExp(`^${escapeRegExp(c)}\\b[\\s,:-]*`, 'i');
    if (re.test(t)) {
      t = t.replace(re, '');
      removed = true;
      break;
    }
  }
  if (!removed) t = t.replace(/^\S+[\s,:-]*/, ''); // a name with a wrong letter: drop the first word
  t = t.replace(/^(to|that)\s+/i, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

const placeOf = async (geocoder, lat, lng) => {
  if (lat == null || lng == null) return null;
  try {
    const p = await geocoder?.reverse(lat, lng);
    if (p) return nameOfPlace(p);
  } catch {
    /* fall through to coordinates */
  }
  return `${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)}`;
};

const tripsOf = async (db, companyId, truckId, period) =>
  (
    await db.query(
      `SELECT t.status, t.started_at, t.ended_at, t.start_latitude, t.start_longitude, t.end_latitude, t.end_longitude,
              t.distance_meters, t.duration_seconds, d.name AS driver_name
         FROM trips t JOIN drivers d ON d.id = t.driver_id
        WHERE t.company_id = $1 AND t.truck_id = $2 AND t.started_at >= $3 AND t.started_at < $4
        ORDER BY t.started_at DESC LIMIT 50`,
      [companyId, truckId, new Date(period.from), new Date(period.to)],
    )
  ).rows;

// "Where did truck 5 / Hodan go?": the trips in the period, each from where to where.
async function routeAnswer({ db, auth, geocoder }, truck, period) {
  const trips = await tripsOf(db, auth.companyId, truck.id, period);
  const head = `**${label(truck)}**, ${period.label}`;
  if (!trips.length) {
    const now = truck.state === 'none' ? '' : `\nLast known position: ${await placeOf(geocoder, truck.latitude, truck.longitude)} (${ago(truck.ageMs, 'en')}).`;
    return `${head}: no trips were recorded.${now}`;
  }
  const dist = trips.reduce((s, t) => s + (t.distance_meters ?? 0), 0);
  const lines = [`${head}: ${trips.length} trip${trips.length === 1 ? '' : 's'}, ${miles(dist)} in total.`];
  for (const t of trips.slice(0, 3)) {
    const from = await placeOf(geocoder, t.start_latitude, t.start_longitude);
    const to = t.status === 'ACTIVE' ? null : await placeOf(geocoder, t.end_latitude, t.end_longitude);
    const when = stamp(new Date(t.started_at).getTime());
    lines.push(`• ${when}: ${from} → ${t.status === 'ACTIVE' ? 'still driving' : to ?? 'unknown'}${t.distance_meters != null ? ` (${miles(t.distance_meters)})` : ''}`);
  }
  if (trips.length > 3) lines.push(`…and ${trips.length - 3} more. Open GPS History or Trips to see the full route.`);
  return lines.join('\n');
}

// "Make a report": one truck, or the whole fleet, for a period.
async function reportAnswer({ db, auth }, truck, period) {
  const title = `Report for ${truck ? `**${label(truck)}**` : 'your fleet'}, ${period.label}`;
  const params = [auth.companyId, new Date(period.from), new Date(period.to)];
  if (truck) {
    const trips = await tripsOf(db, auth.companyId, truck.id, period);
    const dist = trips.reduce((s, t) => s + (t.distance_meters ?? 0), 0);
    const dur = trips.reduce((s, t) => s + (t.duration_seconds ?? 0), 0);
    const drivers = [...new Set(trips.map((t) => t.driver_name))];
    return [
      title,
      `Trips: ${trips.length}`,
      `Distance: ${miles(dist)}`,
      `Driving time: ${hours(dur)}`,
      drivers.length ? `Drivers: ${drivers.join(', ')}` : null,
      truck.state === 'none' ? null : `Last seen: ${ago(truck.ageMs, 'en')}`,
    ].filter(Boolean).join('\n');
  }
  const { rows } = await db.query(
    `SELECT k.truck_number, count(t.id)::int AS trips, COALESCE(sum(t.distance_meters), 0)::float8 AS dist, COALESCE(sum(t.duration_seconds), 0)::float8 AS dur
       FROM trucks k LEFT JOIN trips t ON t.truck_id = k.id AND t.started_at >= $2 AND t.started_at < $3
      WHERE k.company_id = $1 GROUP BY k.id ORDER BY dist DESC, k.truck_number`,
    params,
  );
  const sum = (key) => rows.reduce((s, r) => s + r[key], 0);
  const lines = [title, `Trips: ${sum('trips')}`, `Distance: ${miles(sum('dist'))}`, `Driving time: ${hours(sum('dur'))}`];
  const top = rows.filter((r) => r.trips > 0).slice(0, 5);
  if (top.length) lines.push('Top trucks:', ...top.map((r) => `• ${r.truck_number}: ${miles(r.dist)}, ${r.trips} trip${r.trips === 1 ? '' : 's'}`));
  return lines.join('\n');
}

const TRACK = {
  summary: ['summary', 'fleet', 'overview', 'guud', 'guud ahaan', 'xaalad*', 'status', 'immisa', 'imisa', 'how many', 'tiro', 'total', 'dhammaan', 'all', 'sidee yihiin', 'sidee kuu jiraan', 'xaaladda'],
  offline: ['offline', 'xiriir la aan', 'xiriir ma laha', 'lumay', 'maqan', 'maqan', 'disconnected', 'not reporting', 'kansan', 'ma soo dirin', 'dhimatay'],
  moving: ['moving', 'socda', 'socdaa', 'wadada', 'driving', 'dhaqaaqay', 'orda', 'running'],
  stopped: ['stopped', 'taagan', 'taagnaa', 'parked', 'istaagay', 'istaagan', 'idle', 'joogsaday', 'joogsan'],
  trips: ['trip*', 'safar*', 'socdaal*'],
  loads: ['load*', 'rarka', 'raro', 'rar'],
};

async function trackingAnswer({ db, auth, geocoder, actions, config, text }, tokens, norm, lang) {
  const rows = await fleetRows(db, auth.companyId);
  const link = { to: '/company/live-tracking', so: 'Fur Live Tracking', en: 'Open Live Tracking' };
  const mentioned = findTrucks(rows, tokens, norm);

  // Doing things: message a driver. Always a proposal first; nothing is sent until the person confirms.
  // "tell me ..." / "send me ..." is a question for the assistant, not a message for a driver.
  const forMe = tokens.includes('me') || tokens.includes('us');
  const verb = !forMe && countHits(tokens, norm, ['ask', 'tell', 'email', 'mail', 'message', 'notify', 'remind', 'text', 'send', 'forward', 'share', 'warn']) > 0;
  const loadWord = countHits(tokens, norm, ['load', 'loads']) > 0;
  const wantsAssign = !forMe && loadWord && countHits(tokens, norm, ['assign*', 'give', 'dispatch', 'allocate']) > 0;
  const wantsLoadSend = verb && loadWord && !wantsAssign;
  const wantsLocation = verb && countHits(tokens, norm, ['location', 'gps']) > 0 && !wantsLoadSend && !wantsAssign;
  const wantsCheckin = !wantsAssign && !wantsLoadSend && !wantsLocation && (countHits(tokens, norm, ['are you driving', 'check on', 'check in', 'not moving', 'no movement', 'still driving', 'is he driving', 'is she driving', 'ask if']) > 0 || (verb && countHits(tokens, norm, ['driving']) > 0));
  // "ask Hodan are you delivered": any other message to one driver is a QUESTION for the driver (the person confirms it first).
  const wantsAsk = verb && !wantsAssign && !wantsLoadSend && !wantsLocation && !wantsCheckin && mentioned.length === 1;
  if (actions && (wantsAssign || wantsLoadSend || wantsLocation || wantsCheckin || wantsAsk)) {
    const actLink = { to: '/company/drivers', so: 'Open Drivers', en: 'Open Drivers' };
    if (mentioned.length > 1) return { reply: `I found ${mentioned.length} matches: ${list(mentioned)}. Please name one truck or driver.`, link: actLink };
    let kind = wantsAssign ? 'assign' : wantsLoadSend ? 'load' : wantsLocation ? 'location' : wantsAsk ? 'ask' : 'checkin';
    let who = mentioned[0] ?? null;
    let load = null;
    if (kind === 'load' || kind === 'assign') {
      if (!loadovaOn(auth, config)) return { reply: 'Your plan does not include Loads (Loadova).', link: null };
      const { rows: lr } = await db.query(
        `SELECT l.id, l.load_number, l.status, l.driver_id, d.name AS driver_name, d.user_id AS driver_user_id, u.email AS driver_email
           FROM loads l LEFT JOIN drivers d ON d.id = l.driver_id LEFT JOIN users u ON u.id = d.user_id
          WHERE l.company_id = $1 ORDER BY l.created_at DESC LIMIT 200`,
        [auth.companyId],
      );
      const padded = ` ${norm} `;
      load = lr.find((l) => {
        const n = normalize(l.load_number);
        return n && (padded.includes(` ${n} `) || tokens.includes(compact(l.load_number)));
      });
      if (!load && kind === 'load' && who?.driver_id) load = lr.find((l) => l.driver_id === who.driver_id && l.status !== 'delivered');
      if (!load) return { reply: 'Which load? Say the load number, for example: "send load 1234 to Hodan".', link: { to: '/company/loads', so: 'Open Loads', en: 'Open Loads' } };
      if (kind === 'assign') {
        const loadsLink = { to: '/company/loads', so: 'Open Loads', en: 'Open Loads' };
        if (who && !who.driver_id) return { reply: `${who.truck_number} has no driver assigned.`, link: actLink };
        if (!who?.driver_id) return { reply: 'Which driver? For example: "assign load 1234 to Hodan" (or name the truck).', link: loadsLink };
        if (!who.driver_user_id) return { reply: `${who.driver_name} has no app login, so I cannot send them a load.`, link: actLink };
        if (load.status !== 'assigned') return { reply: `Load #${load.load_number} is already ${load.status.replace('_', ' ')}. Open Loads to change it.`, link: loadsLink };
        if (load.driver_id === who.driver_id) return { reply: `Load #${load.load_number} is already assigned to ${who.driver_name}. To send them the details again, say "send load ${load.load_number} to ${who.driver_name}".`, link: loadsLink };
        const was = load.driver_name ? ` It is now assigned to ${load.driver_name}; this will move it.` : '';
        const id = actions.propose(auth, 'assign', { driverId: who.driver_id, truckId: who.id, truckNumber: who.truck_number, loadId: load.id });
        return {
          reply: `I can assign load **#${load.load_number}** to **${who.driver_name}** (truck ${who.truck_number}) and email and notify them the full details.${was}
Do it?`,
          action: { id, label: 'Assign and send', button: 'Assign & send' },
          link: null,
        };
      }
      if (!load.driver_id) return { reply: `Load #${load.load_number} has no driver yet. Assign a driver first.`, link: { to: '/company/loads', so: 'Open Loads', en: 'Open Loads' } };
      who = { driver_id: load.driver_id, driver_name: load.driver_name, driver_user_id: load.driver_user_id, driver_email: load.driver_email, truck_number: null };
    } else if (!who) {
      return { reply: 'Which driver or truck? For example: "ask Hodan to turn on location" or "check on truck 5".', link: actLink };
    }
    if (!who.driver_id) return { reply: `${who.truck_number} has no driver assigned.`, link: actLink };
    if (!who.driver_user_id) return { reply: `${who.driver_name} has no app login, so I cannot message them.`, link: actLink };
    if (kind === 'checkin' && who.state === 'moving') {
      return { reply: `${label(who)} is moving right now (${Math.round((who.speed_mps ?? 0) * MPS_TO_MPH)} mph). No need to check.`, link: { to: '/company/live-tracking', so: 'Open Live Tracking', en: 'Open Live Tracking' } };
    }
    if (kind === 'ask') {
      const question = extractQuestion(text, who);
      const first = String(who.driver_name ?? '').split(' ')[0] || 'Hodan';
      if (question.length < 2) return { reply: `What should I ask ${who.driver_name}? For example: "ask ${first} are you delivered".`, link: actLink };
      if (/https?:\/\/|www\./i.test(question)) return { reply: 'Links cannot be sent to drivers from here.', link: null };
      const askId = actions.propose(auth, 'ask', { driverId: who.driver_id, truckNumber: who.truck_number, question });
      const askTo = who.driver_email ? ` (${maskEmail(who.driver_email)})` : '';
      return {
        reply: `I can email and notify **${who.driver_name}**${askTo} with your question:\n"${question}"\nThe driver can answer by replying to the email.\nSend it?`,
        action: { id: askId, label: 'Send question', button: 'Send' },
        link: null,
      };
    }
    const minutes = who.ageMs == null ? null : who.ageMs / 60000;
    const data = { driverName: who.driver_name, company: auth.user.company_name, truckNumber: who.truck_number, minutes, load };
    if (kind === 'load') data.load = { load_number: load.load_number, status: load.status }; // preview only; the real details are read again when sending
    const msg = kind === 'load' ? { subject: `Load #${load.load_number}`, pushBody: 'Full load details (pickup, dropoff, time, broker, truck) by email and notification.' } : buildMessage(kind, data);
    const id = actions.propose(auth, kind, { driverId: who.driver_id, truckNumber: who.truck_number, minutes, loadId: load?.id });
    const to = who.driver_email ? ` (${maskEmail(who.driver_email)})` : '';
    return {
      reply: `I can email and notify **${who.driver_name}**${to}.
Email subject: "${msg.subject}"
Notification: "${msg.pushBody}"
Send it?`,
      action: { id, label: 'Send email + notification' },
      link: null,
    };
  }

  // Jobs: "where did X go?" and "make a report".
  const wantsReport = countHits(tokens, norm, ['report*', 'warbixin*']) > 0;
  const wantsRoute = !wantsReport && (countHits(tokens, norm, ['route', 'routes', 'path', 'visited', 'places', 'went', 'travelled', 'traveled', 'been', 'goes', 'passes', 'drove', 'driven', 'history', 'maray', 'maraa', 'tegay', 'jidka', 'where did', 'where has', 'where does', 'where have']) > 0);
  if (wantsReport || wantsRoute) {
    const reportLink = { to: '/company/reports', so: 'Open Reports', en: 'Open Reports' };
    const routeLink = { to: '/company/gps-history', so: 'Open GPS History', en: 'Open GPS History' };
    if (mentioned.length > 1) {
      return { reply: `I found ${mentioned.length} matches: ${list(mentioned)}. Please name one truck or driver.`, link: wantsReport ? reportLink : routeLink };
    }
    if (wantsReport) {
      const period = parsePeriod(norm, 7);
      return { reply: await reportAnswer({ db, auth, geocoder }, mentioned[0] ?? null, period), link: reportLink };
    }
    if (!mentioned.length) {
      return { reply: 'Which truck or driver? For example: "where did truck 5 go today?" or "where did Hodan go yesterday?"', link: routeLink };
    }
    return { reply: await routeAnswer({ db, auth, geocoder }, mentioned[0], parsePeriod(norm, 1)), link: routeLink };
  }

  if (mentioned.length === 1) return { reply: await describeTruck(mentioned[0], lang, geocoder), link };
  if (mentioned.length > 1 && mentioned.length <= 5) {
    const parts = [];
    for (const r of mentioned) parts.push(await describeTruck(r, lang, geocoder));
    return { reply: parts.join('\n\n'), link };
  }
  if (mentioned.length > 5) {
    return { reply: lang === 'so' ? `Waxaan helay ${mentioned.length} gaari: ${list(mentioned)}. Fadlan sheeg mid.` : `I found ${mentioned.length} trucks: ${list(mentioned)}. Please name one.`, link };
  }

  const q = (k) => countHits(tokens, norm, TRACK[k]) > 0;
  const truckWord = countHits(tokens, norm, W.truck) > 0 || countHits(tokens, norm, W.driver) > 0;

  if (q('loads') && loadovaOn(auth, config)) {
    const { rows: lr } = await db.query(`SELECT status, count(*)::int AS n FROM loads WHERE company_id = $1 AND status <> 'delivered' GROUP BY status`, [auth.companyId]);
    const n = (s) => lr.find((r) => r.status === s)?.n ?? 0;
    const reply = lang === 'so'
      ? `Loads furan: ${n('assigned')} la xilsaaray (assigned), ${n('picked_up')} la qaaday (picked up).`
      : `Open loads: ${n('assigned')} assigned, ${n('picked_up')} picked up.`;
    return { reply, link: { to: '/company/loads', so: 'Fur Loads', en: 'Open Loads' } };
  }
  if (q('trips') && countHits(tokens, norm, ['active', 'socda', 'socdaa', 'hadda', 'now', 'currently', 'furan']) > 0) {
    const { rows: tr } = await db.query(
      `SELECT d.name AS driver_name, t.truck_number FROM trips p JOIN drivers d ON d.id = p.driver_id JOIN trucks t ON t.id = p.truck_id
        WHERE p.company_id = $1 AND p.status = 'ACTIVE' ORDER BY p.started_at DESC LIMIT 20`,
      [auth.companyId],
    );
    const reply = !tr.length
      ? (lang === 'so' ? 'Hadda safar ma socdo.' : 'No trips in progress right now.')
      : (lang === 'so' ? `Safarro socda: ${tr.length}. ` : `Trips in progress: ${tr.length}. `) + tr.map((x) => `${x.truck_number} (${x.driver_name})`).join(', ');
    return { reply, link: { to: '/company/trips', so: 'Fur Trips', en: 'Open Trips' } };
  }

  const pick = (state) => rows.filter((r) => r.state === state);
  const stateList = (state, so, en) => {
    const l = pick(state);
    const reply = !l.length ? (lang === 'so' ? `Ma jiro gaari ${so}.` : `No trucks ${en}.`) : `${lang === 'so' ? so[0].toUpperCase() + so.slice(1) : en[0].toUpperCase() + en.slice(1)}: ${l.length}. ${list(l)}`;
    return { reply, link };
  };
  if (q('offline')) return stateList('offline', 'offline ah', 'offline');
  if (q('moving') && !q('summary')) return stateList('moving', 'socda', 'moving');
  if (q('stopped') && !q('summary')) return stateList('stopped', 'taagan', 'stopped');
  if (q('summary') && (truckWord || tokens.length <= 3)) {
    const c = (s) => pick(s).length;
    const reply = lang === 'so'
      ? `Gaadiidkaaga: ${rows.length}.\nSocda: ${c('moving')}\nTaagan: ${c('stopped')}\nOffline: ${c('offline')}\nXog la'aan: ${c('none')}`
      : `Your fleet: ${rows.length} trucks.\nMoving: ${c('moving')}\nStopped: ${c('stopped')}\nOffline: ${c('offline')}\nNo data yet: ${c('none')}`;
    return { reply, link };
  }
  return null;
}

// ---------------------------------------------------------------- the entry point
const SUGGESTIONS = {
  company: {
    so: ['Gaadiidkaaga xaaladdooda', 'Kuwee offline ah?', 'Sidee gaari ugu daraa?', 'Sidee load u sameeyaa?'],
    en: ['Fleet summary', 'Which trucks are offline?', 'Make a report for the last 7 days', 'How do I add a truck?'],
  },
  admin: {
    so: ['Sidee shirkad u xidhaa?', 'Requests cusub', 'Payments fashilmay'],
    en: ['How do I block a company?', 'New requests', 'Failed payments'],
  },
};

const HELLO = ['salaan', 'nabad', 'hello', 'hi', 'hey', 'asc', 'salaam', 'good morning', 'subax wanaagsan', 'galab wanaagsan', 'hayo'];
const THANKS = ['mahadsanid', 'mahad', 'thanks', 'thank you', 'thx', 'waad mahadsan tahay'];

export async function answer({ db, auth, geocoder, actions, config }, message) {
  const text = String(message ?? '').trim().slice(0, 300);
  // The assistant speaks English only. (It still understands a few Somali words, but always answers in English.)
  const lang = 'en';
  const norm = normalize(text);
  const tokens = norm ? norm.split(' ') : [];
  const role = auth.role;
  const isCompany = role === 'COMPANY_ADMIN' || role === 'DISPATCHER';
  const suggestions = (isCompany ? SUGGESTIONS.company : SUGGESTIONS.admin)[lang];

  if (!tokens.length) {
    return { reply: lang === 'so' ? 'Qor su\'aashaada.' : 'Type your question.', suggestions };
  }
  if (tokens.length <= 4 && countHits(tokens, norm, THANKS) > 0) {
    return { reply: lang === 'so' ? 'Adigu mahadsan! Wax kale ma i weydiin kartaa.' : 'You are welcome! Ask me anything else.', suggestions };
  }
  if (tokens.length <= 4 && countHits(tokens, norm, HELLO) > 0) {
    return {
      reply: lang === 'so'
        ? 'Salaan! Waxaan ku caawin karaa sida loo isticmaalo dashboard-ka' + (isCompany ? ', iyo inaan kuu sheego meesha gaadiidkaagu ku yaalaan.' : '.')
        : 'Hello! I can help you use the dashboard' + (isCompany ? ', and tell you where your trucks are.' : '.'),
      suggestions,
    };
  }

  const topic = pickTopic(tokens, norm, role);
  const how = countHits(tokens, norm, ['sidee', 'how', 'tilmaan*', 'caawin', 'caawimo', 'help']) > 0;

  // "How do I ..." questions go to the help topics first; everything else tries the live data first.
  let tracked = null;
  if (isCompany && !(how && topic)) tracked = await trackingAnswer({ db, auth, geocoder, actions, config, text }, tokens, norm, lang);
  if (tracked) return { ...tracked, link: localizeLink(tracked.link, lang), suggestions };

  if (topic) return { reply: topic[lang], link: localizeLink(topic.link, lang), suggestions };
  return {
    reply: lang === 'so'
      ? 'Ma fahmin si fiican. Isku day: "gaari 5 xagee yaal?", "immisa gaari ayaa socda?", ama "sidee darawal ugu daraa?".'
      : 'I did not understand that. I can: show where a truck is ("where is truck 5?"), list moving or offline trucks, report on a period ("make a report"), ask a driver something ("ask Ali are you delivered"), assign or send a load ("assign load 1234 to Ali"), and explain how to use the dashboard ("how do I add a driver?").',
    suggestions,
  };
}

function localizeLink(link, lang) {
  return link ? { to: link.to, label: link[lang] } : null;
}
