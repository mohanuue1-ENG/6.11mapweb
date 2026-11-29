# VPS iyo Ammaanka: sida 6.11 TruckOS loo dejiyay (si loo isticmaalo project kale)

Faylkan wuxuu sharxayaa **waxa dhabta ah** ee ku jira koodhka iyo faylasha `deploy/`. Ma jiro wax qarsoodi ah halkan.
Qaybta 6 waxay sheegaysaa waxa **aan weli la samayn**: ha ka boodin.

---

## 1. Sawirka weyn

```
Qofka (browser / app)
      │  HTTPS
      ▼
 Cloudflare  (HTTPS, DNS, ilaalin DDoS)
      │
      ▼
 VPS (Ubuntu)  ── firewall (ufw): SSH, HTTP, HTTPS kaliya
      │
   nginx  ── website (faylasha la dhisay) + /api  + /socket.io
      │  (127.0.0.1:4000, gudaha kaliya)
      ▼
  Node API (systemd: app-api)  ── user "app" (aan lahayn shell)
      │  (127.0.0.1:5432, gudaha kaliya)
      ▼
  PostgreSQL
```

Dhammaan waa **hal server**. Database-ku looma furin internet-ka; API-ga iyo database-ka waxay ku dhegan yihiin `127.0.0.1`.

## 2. Habka deploy-ka (code → VPS)

1. Adiga ayaa `git push` u sameeya `main`.
2. **GitHub Actions** (`.github/workflows/ci-cd.yml`):
   - Job 1 "build": `npm ci`, `npm audit` (hubi dilaal la yaqaan), **tests**, dhis website-ka, bilow server-ka oo hubi `/health`, kadibna ka samee `release.tar.gz` + checksum (sha256).
   - Job 2 "deploy": kaliya `main`, kaliya haddii `DEPLOY_ENABLED=true`, kaliya hal mar (concurrency). Furayaasha waxay ku jiraan **Environment "automatic deploy"** (secrets), looma bixiyo pull requests.
3. SSH ayaa lagu diraa VPS-ka. Furaha SSH-ga GitHub (**deploy key**) wuxuu ku xaddidan yahay `command="/usr/local/bin/receive-release",restrict` → wuxuu **ku shaqayn karaa hal script oo keliya**, ma furi karo shell.
4. `receive-release.sh` (user "deploy"):
   - hubiyo in commit iyo checksum ay sax yihiin (regex iyo sha256),
   - ku fur release cusub `/srv/app/releases/<commit>`,
   - qor APP_ENV `/srv/app/shared/app.env` (mode 640, kooxda `app` kaliya),
   - beddel link-ga `current`, dib u bilow `app-api` (sudo oo loo oggol yahay **kaliya** `systemctl restart app-api`),
   - hubi `/health` 60 ilbiriqsi; **haddii uu fashilmo, ku laabo release-kii hore**,
   - kaydi 5 release ee ugu dambeeya.
5. Dhamaadka, furaha SSH iyo app.env waa laga tirtiraa runner-ka (`if: always()`).

## 3. Ilaalinta server-ka (VPS)

| Waxa | Sida |
|---|---|
| Firewall | `ufw`: SSH, 80, 443 kaliya |
| Users | `deploy` (qaadaa release), `app` (system user, shell la'aan, wuxuu wadaa API-ga) |
| Root | lama isticmaalo deploy-ka |
| sudo | `deploy` wuxuu tiraa `restart app-api` kaliya |
| systemd | `NoNewPrivileges`, `ProtectSystem=full`, `PrivateTmp`, `Restart=always` |
| Qarsoodiga | `app.env` mode 640, ma gelayo git; waxaa ku jira secrets GitHub |
| Database | user gaar ah (`drive611`), password random 48 xaraf, ku dhegan `127.0.0.1` |
| HTTPS | certbot (Let's Encrypt) + Cloudflare |

## 4. Ilaalinta API-ga (koodhka)

**Aqoonsiga**
- Password: `bcrypt` (12 rounds). Siyaasad: 8+ xaraf, xaraf weyn/yar, lambar, calaamad, liis password-yo caadi ah (oo leet-ka la fahmay), server-ku wuu dhaqangeliyaa (ma ku xirna website-ka).
- **JWT access** 15 daqiiqo; **refresh token** 30 maalin, **rotation** (mid walba hal mar), haddii refresh-ka la isticmaalo labo jeer, qoyska token-ka oo dhan waa la xidhaa (sirqad).
- Refresh-ka website-ku: **cookie httpOnly + secure + sameSite**; app-ka: SecureStore.
- Code login (email) 6 digit, 10 daqiiqo, 5 isku day, 5 code saacaddii.
- **10 password khaldan** oo isku xigta → account **is-block gareeya**, session-yada waa la xidhaa (Super Admin lama xidho, si aan loo xidhin). 10 lacag fashilantay → shirkaddu waa is-block gareeysaa.

**Xogta soo booqdaha (multi-tenant)**
- Shirkad walba xogteeda waa gooni. `req.auth.companyId` (ka timaada session, **ma ka timaado request body**) waa aqoonsiga kaliya ee handlers-ku isticmaali karaan. Tests ayaa hubiya in shirkad A aysan arki karin xogta shirkad B (`isolation.test.js`).
- Doorarka: SUPER_ADMIN, COMPANY_ADMIN, DISPATCHER, DRIVER, mid walba ilaalin route ah (`requireRole`). Driver-ku wuxuu arkaa **xogtiisa oo keliya** (load-ka lacagtiisa lama muujiyo).
- Lacagta: Stripe webhook oo **saxiixa lagu hubiyo** (raw body), ma jiro kaarka gudaha database-ka.
- Waxa la diiwaangeliyo: audit log (sign-in, wax-ka-beddel); **password iyo token marnaba lama kaydiyo**.

**Dalabka (request)**
- `helmet()` (headers ammaan), `cors` oo ku xaddidan URL-ka website-ka (`CLIENT_URL`).
- `express.json` xadkiisu 100kb (GPS batch 1mb).
- **Rate limit**: guud, gaar ah login/register, gaar ah GPS.
- Validation: `zod` meel walba (`.strict()` → goobo aan la oggolayn waa la diidaa). SQL-ka: query parameters (`$1`), ma jiro isku-xirid qoraal.
- `trust proxy` si IP-ga dhabta ah loo helo (rate limit iyo audit).

**Hubinta joogtada ah (CI)**
- `npm audit` (high) ka hor deploy; tests (>150) ka hor deploy; Actions oo lagu xidhay **commit SHA** (ma isticmaalaan "latest").

## 5. Si loo isticmaalo project kale (liiska)

1. VPS cusub (Ubuntu), domain → Cloudflare (A record u dhig IP-ga, "Full (strict)" SSL).
2. Ku shaqee `deploy/setup-server.sh` (beddel magaca repo iyo `drive611`). Wuxuu sameeyaa users, firewall, nginx, Postgres, deploy key, HTTPS.
3. GitHub: Environment `automatic deploy` → secrets `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_SSH_KEY`, `APP_ENV`; variable `DEPLOY_ENABLED=true`. **Ha ku soo dirin chat.**
4. Koobiyee `ci-cd.yml`, `receive-release.sh`, `app-api.service`, `nginx.conf`.
5. Koodhka: helmet, cors, rate limit, zod, bcrypt, JWT oo gaaban + refresh rotation, `companyId` ka session, audit log, tests isolation.
6. Dhammaan secrets (`JWT_ACCESS_SECRET`, DB, Stripe, SMTP) → `APP_ENV` kaliya. **Marnaba git, marnaba zip, marnaba chat.**

## 6. Xaaladda dhabta ah ee VPS-ka (la hubiyay 29-ka Nov 2026)

| Waxa | Xaalad |
|---|---|
| SSH: root login dami, password login dami, 3 isku day, furayaal kaliya | ✅ sameysan |
| fail2ban | ✅ daaran (sshd jail) |
| Cusboonaysiin amni toos ah (`unattended-upgrades`) | ✅ daaran |
| Firewall: SSH + 443 **IP-yada Cloudflare kaliya**, port 80 xiran | ✅ sameysan |
| Headers amni **API-ga** (helmet) | ✅ jira (laakiin laba jeer, nginx iyo helmet) |
| Headers amni **website-ka (bogagga)** | ❌ ma yimaadaan: `add_header Cache-Control` gudaha `location` ayaa tirtiraya kuwa server-level |
| Backup database | ❌ ma jiro (`dpkg-db-backup` waa liiska package-yada, ma ahan Postgres) |
| Backup **meel kale** (off-server) | ❌ ma jiro |
| Monitoring (uptime iyo digniin) | ❌ ma jiro |

**Hagaajinta:** `deploy/apply-hardening.sh <magaca-site-ka-nginx>` (mar keliya, root). Wuxuu:
1. Ku shubaa headers (`nginx-security-headers.conf`) gudaha `location /` iyo `/assets/` (API-ga ma taabto), hubiyaa `nginx -t`, haddii uu fashilmo ku celiyaa file-kii hore.
2. Ku rakibaa backup maalinle ah (`/usr/local/bin/db-backup`, 02:30, 14 maalmood, `/srv/backups`).

**CSP:** waa `Content-Security-Policy-Report-Only` marka hore (waxba ma jebiyo; browser-ku wuxuu console-ka ku qoraa waxa uu xidhi lahaa). Marka console-ku nadiif yahay bog kasta, magaca ka beddel `Content-Security-Policy`.
**Haddii script-ka gudaha ah ee `index.html` la beddelo, hash-ka CSP-ga waa in la cusboonaysiiyo.**

**Off-server copy (backup meel kale):** backup-ka isla server-ka ma badbaadiyo haddii server-ku lumo. Ku dar nuqul toddobaadle ah meel kale (tusaale `rclone` oo loo diro Backblaze B2 / Google Drive, oo encrypted).
**Monitoring bilaash:** UptimeRobot oo hubinaya `https://611truckos.com/api/v1/health` 5 daqiiqo kasta, email marka uu dhaco.

## 7. Amarro waxtar leh (VPS)

```
systemctl status app-api
journalctl -u app-api -n 100 --no-pager
curl http://127.0.0.1:4000/api/v1/health
ufw status
```

> Faylkani waxa uu ka soo baxay akhrinta koodhka. Xaaladda dhabta ah ee VPS-ka (users, ufw, SSH config) **laguma hubin** server-ka laftiisa.
