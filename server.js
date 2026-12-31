// Pengatur Jadwal Shift — versi web mandiri, banyak toko (multi-tenant)
// Siapa pun bisa membuat toko sendiri; tiap toko punya pemilik toko/leader, crew,
// shift, dan jadwal sendiri-sendiri, tidak campur dengan toko lain.
// Crew bergabung memakai kode undangan toko dari leadernya.
// Node.js tanpa framework, database SQLite bawaan Node (node:sqlite).
// Jalankan: node server.js   (butuh Node >= 22.5, disarankan 24)
// Cukup 2 file untuk upload/deploy: server.js + package.json.
// Halaman HTML ditanam di bawah (indexHtml), tidak ada folder public lagi.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'jadwal.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');

// ---------- kode undangan toko ----------
// 8 karakter tanpa huruf/angka yang mirip (O/0, I/1), ditampilkan XXXX-XXXX.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeInviteCode() {
  let raw = '';
  for (let i = 0; i < 8; i++) raw += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return raw;
}
const formatCode = (raw) => raw ? `${raw.slice(0, 4)}-${raw.slice(4)}` : '';
const normalizeCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// ---------- skema + migrasi dari versi satu toko ----------
function tableColumns(table) {
  try { return db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name); }
  catch { return []; }
}
function createSchema() {
  db.exec(`
  CREATE TABLE IF NOT EXISTS stores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    invite_code TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    pass_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'crew',          -- owner | leader | crew
    status TEXT NOT NULL DEFAULT 'pending',     -- pending | active | rejected | kicked
    display_name TEXT,                          -- nama tampilan pilihan user sendiri
    leader_alias TEXT,                          -- nama panggilan khusus di mata leader toko
    theme TEXT NOT NULL DEFAULT 'gelap',        -- tema tampilan pilihan user sendiri
    theme_photo BLOB,                           -- foto latar tema milik user sendiri
    theme_photo_type TEXT,
    theme_photo_at INTEGER,
    notif_sound INTEGER NOT NULL DEFAULT 1,  -- suara notifikasi pilihan user
    is_main INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (store_id, name_key)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS shift_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    start_time TEXT NOT NULL DEFAULT '',
    end_time TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#0f766e',
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS assignments (
    store_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    date TEXT NOT NULL,                          -- YYYY-MM-DD
    shift_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, date)
  );
  CREATE TABLE IF NOT EXISTS holidays (
    store_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    PRIMARY KEY (store_id, date)
  );
  CREATE TABLE IF NOT EXISTS swap_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL,
    requester_id INTEGER NOT NULL,
    target_id INTEGER NOT NULL,
    requester_date TEXT NOT NULL,                -- tanggal shift pengaju
    target_date TEXT NOT NULL,                   -- tanggal shift karyawan tujuan
    requester_shift_id INTEGER NOT NULL,         -- shift pengaju saat diajukan
    target_shift_id INTEGER NOT NULL,            -- shift tujuan saat diajukan
    status TEXT NOT NULL DEFAULT 'waiting_target',
    -- waiting_target | waiting_leader | approved |
    -- rejected_target | rejected_leader | cancelled
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    tab TEXT NOT NULL DEFAULT 'jadwal',
    dedupe_key TEXT,
    is_read INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_dedupe
    ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS schedule_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    kind TEXT NOT NULL,              -- libur | shift | catatan
    shift_id INTEGER,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | done | rejected
    visibility TEXT NOT NULL DEFAULT 'public', -- public | leader (hanya leader/co-leader + pembuat)
    decided_by INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS password_recovery (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    code_hash TEXT NOT NULL,         -- hash untuk verifikasi
    code_enc TEXT NOT NULL,          -- salinan terenkripsi hanya untuk ditampilkan ke co-leader
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    body TEXT NOT NULL,
    sender_role TEXT NOT NULL,       -- owner | leader | crew (tanpa nama orang/toko)
    status TEXT NOT NULL DEFAULT 'pending', -- pending | done | rejected
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS login_attempts (
    key TEXT PRIMARY KEY,
    fails INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0
  );
  `);
}
function migrateOldSingleStore() {
  const cols = tableColumns('users');
  if (!cols.length || cols.includes('store_id')) return; // baru / sudah multi-toko
  // Database versi lama (satu toko): bungkus semua data lama jadi satu toko
  // supaya akun leader dan jadwal yang sudah ada tidak hilang.
  db.exec('BEGIN');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS stores (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      invite_code TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);`);
    let code = makeInviteCode();
    while (db.prepare('SELECT id FROM stores WHERE invite_code=?').get(code)) code = makeInviteCode();
    const info = db.prepare('INSERT INTO stores (name,invite_code,created_at) VALUES (?,?,?)')
      .run('Toko Saya', code, Date.now());
    const storeId = Number(info.lastInsertRowid);
    db.exec(`
      CREATE TABLE users_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT, store_id INTEGER NOT NULL,
        name TEXT NOT NULL, name_key TEXT NOT NULL, pass_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'crew', status TEXT NOT NULL DEFAULT 'pending',
        is_main INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        UNIQUE (store_id, name_key));
      INSERT INTO users_new (id,store_id,name,name_key,pass_hash,role,status,is_main,created_at)
        SELECT id,${storeId},name,name_key,pass_hash,role,status,is_main,created_at FROM users;
      DROP TABLE users; ALTER TABLE users_new RENAME TO users;
      CREATE TABLE shift_types_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT, store_id INTEGER NOT NULL,
        name TEXT NOT NULL, start_time TEXT NOT NULL DEFAULT '',
        end_time TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#0f766e',
        sort INTEGER NOT NULL DEFAULT 0);
      INSERT INTO shift_types_new (id,store_id,name,start_time,end_time,color,sort)
        SELECT id,${storeId},name,start_time,end_time,color,sort FROM shift_types;
      DROP TABLE shift_types; ALTER TABLE shift_types_new RENAME TO shift_types;
      CREATE TABLE assignments_new (
        store_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        date TEXT NOT NULL, shift_id INTEGER NOT NULL,
        PRIMARY KEY (user_id, date));
      INSERT INTO assignments_new (store_id,user_id,date,shift_id)
        SELECT ${storeId},user_id,date,shift_id FROM assignments;
      DROP TABLE assignments; ALTER TABLE assignments_new RENAME TO assignments;
      CREATE TABLE holidays_new (
        store_id INTEGER NOT NULL, date TEXT NOT NULL,
        PRIMARY KEY (store_id, date));
      INSERT INTO holidays_new (store_id,date) SELECT ${storeId},date FROM holidays;
      DROP TABLE holidays; ALTER TABLE holidays_new RENAME TO holidays;
    `);
    db.exec('COMMIT');
    console.log(`Migrasi: data lama dibungkus jadi toko "Toko Saya", kode undangan ${formatCode(code)}`);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
migrateOldSingleStore();
createSchema();
// Migrasi database yang sudah ada: tambah kolom nama tampilan bila belum ada.
// Data lama tidak hilang; yang belum mengganti nama tampil memakai nama login.
for (const col of ['display_name', 'leader_alias']) {
  if (!tableColumns('users').includes(col))
    db.exec(`ALTER TABLE users ADD COLUMN ${col} TEXT`);
}
// Kolom tema tampilan per user; akun lama mulai dari tema gelap.
if (!tableColumns('users').includes('theme'))
  db.exec("ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT 'gelap'");
// Kolom suara notifikasi per user; akun lama mulai menyala.
if (!tableColumns('users').includes('notif_sound'))
  db.exec('ALTER TABLE users ADD COLUMN notif_sound INTEGER NOT NULL DEFAULT 1');
// Kolom privasi request jadwal; request lama dianggap publik (semua bisa baca).
if (tableColumns('schedule_requests').length && !tableColumns('schedule_requests').includes('visibility'))
  db.exec("ALTER TABLE schedule_requests ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'");
// Kolom foto tema per user; akun lama tanpa foto tetap normal.
for (const [col, type] of [['theme_photo','BLOB'],['theme_photo_type','TEXT'],['theme_photo_at','INTEGER']]) {
  if (!tableColumns('users').includes(col))
    db.exec(`ALTER TABLE users ADD COLUMN ${col} ${type}`);
}

// ---------- util ----------
const now = () => Date.now();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pw, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = crypto.scryptSync(pw, parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}
const nameKey = (n) => String(n || '').trim().toLowerCase();
const validName = (n) => typeof n === 'string' && n.trim().length >= 2 && n.trim().length <= 40;
const validStoreName = (n) => typeof n === 'string' && n.trim().length >= 2 && n.trim().length <= 60;
const validPass = (p) => typeof p === 'string' && p.length >= 4; // tanpa batas maksimum
// Nama tampilan/alias: kosong = hapus (balik ke nama pilihan sendiri/login), maks 40.
const cleanDisplayName = (n) => typeof n === 'string' ? n.trim().replace(/\s+/g, ' ') : null;
const validDisplayName = (n) => { const c = cleanDisplayName(n); return c !== null && c.length <= 40; };
const validDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const validTime = (t) => t === '' || /^([01]\d|2[0-3]):[0-5]\d$/.test(t || '');
const validColor = (c) => /^#[0-9a-fA-F]{6}$/.test(c || '');
// Tema tampilan per user, tersimpan di akun (ikut login di HP lain).
const THEMES = ['gelap', 'terang', 'biru', 'ungu', 'hijau', 'foto'];
const validTheme = (t) => THEMES.includes(t);
// Tema 'foto' hanya berlaku bila user memang punya foto tema; selain itu
// (termasuk nilai lama/ngawur) jatuh ke gelap, akun lama tidak error.
const themeOf = (u) => {
  if (!u || !validTheme(u.theme)) return 'gelap';
  if (u.theme === 'foto' && !u.theme_photo_type) return 'gelap';
  return u.theme;
};
// Foto tema: hasil kompres browser, maks 700KB, hanya jpeg/png/webp asli.
const MAX_THEME_PHOTO = 700 * 1024;
function detectImageType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a].every((v,i)=>buf[i]===v)) return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii',0,4) === 'RIFF' && buf.toString('ascii',8,12) === 'WEBP') return 'image/webp';
  return null;
}

function seedShifts(storeId) {
  const ins = db.prepare('INSERT INTO shift_types (store_id,name,start_time,end_time,color,sort) VALUES (?,?,?,?,?,?)');
  ins.run(storeId, 'Pagi', '07:30', '', '#f97316', 1);
  ins.run(storeId, 'Middle', '10:00', '', '#8b5cf6', 2);
  ins.run(storeId, 'Siang', '14:00', '', '#2563eb', 3);
  ins.run(storeId, 'Libur', '', '', '#6b7280', 4);
}
function newInviteCode() {
  let code = makeInviteCode();
  while (db.prepare('SELECT id FROM stores WHERE invite_code=?').get(code)) code = makeInviteCode();
  return code;
}
const storeByCode = (code) =>
  db.prepare('SELECT * FROM stores WHERE invite_code=?').get(normalizeCode(code)) || null;
// Peran di dalam satu toko: Pemilik Toko (owner) di atas Leader, lalu Crew.
// Pemilik dan leader sama-sama pengelola toko; pembuat aplikasi tidak
// memantau toko orang (desentralisasi), hanya angka total anonim yang publik.
const isOwner = (u) => !!u && u.role === 'owner';
const isManager = (u) => !!u && (u.role === 'owner' || u.role === 'leader');
const roleLabel = (role) => role === 'owner' ? 'Pemilik Toko' : role === 'leader' ? 'Leader' : 'Crew';
function publicStats() {
  const row = db.prepare(
    `SELECT COUNT(DISTINCT store_id) AS stores, COUNT(*) AS people
     FROM users WHERE status='active'`).get();
  return { stores: row ? row.stores : 0, people: row ? row.people : 0 };
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)')
    .run(sha256(token), userId, now() + 30 * 24 * 3600 * 1000);
  return token;
}
function sessionUser(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)sesi=([a-f0-9]+)/);
  if (!m) return null;
  const row = db.prepare(
    `SELECT u.id, u.store_id, u.name, u.name_key, u.pass_hash, u.role, u.status,
            u.display_name, u.leader_alias, u.theme, u.theme_photo_type, u.theme_photo_at, u.notif_sound,
            u.is_main, u.created_at, s.name AS store_name, s.invite_code AS store_code
     FROM sessions se JOIN users u ON u.id=se.user_id JOIN stores s ON s.id=u.store_id
     WHERE se.token_hash=? AND se.expires_at>?`).get(sha256(m[1]), now());
  if (!row || row.status !== 'active') return null;
  return row;
}
// Nama yang tampil tergantung siapa yang melihat:
// - leader melihat karyawan lain dengan alias pilihan leader (bila ada);
// - selain itu semua orang (termasuk crew lain dan dirinya sendiri)
//   melihat nama tampilan pilihan user itu sendiri, atau nama login bila belum diganti.
function effectiveName(u, viewer) {
  if (viewer && isManager(viewer) && viewer.id !== u.id && u.leader_alias) return u.leader_alias;
  return u.display_name || u.name;
}
function publicUser(u, viewer) {
  const out = { id: u.id, name: u.name, displayName: effectiveName(u, viewer),
    ownDisplayName: u.display_name || '', role: u.role, status: u.status, isMain: !!u.is_main };
  // Alias hanya dikirim ke pemilik/leader toko itu, tidak ke crew.
  if (viewer && isManager(viewer)) out.leaderAlias = u.leader_alias || '';
  return out;
}
function publicMe(u) {
  const me = publicUser(u, u);
  me.theme = themeOf(u);
  me.hasPhotoTheme = !!u.theme_photo_type;
  me.photoThemeAt = u.theme_photo_at || 0;
  me.swapBadge = swapActionCount(u);
  me.notifSound = u.notif_sound !== 0;
  me.notifBadge = unreadNotifCount(u);
  // leaderCount = jumlah pengelola aktif (pemilik + leader) untuk peringatan
  // pemulihan sandi; nama lama dipertahankan agar klien lama tidak rusak.
  me.leaderCount = db.prepare("SELECT COUNT(*) AS n FROM users WHERE store_id=? AND role IN ('owner','leader') AND status='active'").get(u.store_id).n;
  me.managerCount = me.leaderCount;
  me.ownerCount = db.prepare("SELECT COUNT(*) AS n FROM users WHERE store_id=? AND role='owner' AND status='active'").get(u.store_id).n;
  me.scheduleReminder = isManager(u) ? scheduleReminderInfo(u) : null;
  me.store = { id: u.store_id, name: u.store_name };
  // Kode undangan hanya ditunjukkan ke pemilik/leader toko itu.
  if (isManager(u)) me.store.inviteCode = formatCode(u.store_code);
  return me;
}


// ---------- notifikasi + Web Push ----------
// Notifikasi tersimpan per user (daftar + badge belum dibaca) dan dikirim
// juga sebagai Web Push (VAPID, RFC 8291 aes128gcm) ke HP yang sudah
// mengizinkan, tanpa dependensi npm dan tanpa layanan berbayar.
function unreadNotifCount(u) {
  if (!u) return 0;
  const row = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND is_read=0').get(u.id);
  return row ? row.n : 0;
}
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (str) => Buffer.from(String(str || ''), 'base64url');
function appSetting(key) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row ? row.value : null;
}
function setAppSetting(key, value) {
  db.prepare(`INSERT INTO app_settings (key,value) VALUES (?,?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
}
// Kunci VAPID dibuat sekali oleh server dan disimpan di database.
function vapidKeys() {
  const saved = appSetting('vapid_keys');
  if (saved) { try { return JSON.parse(saved); } catch {} }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  const rawPub = Buffer.concat([Buffer.from([4]), fromB64url(pubJwk.x), fromB64url(pubJwk.y)]);
  const keys = { publicKey: b64url(rawPub), privateJwk: privJwk };
  setAppSetting('vapid_keys', JSON.stringify(keys));
  return keys;
}
function vapidJwt(endpoint) {
  const keys = vapidKeys();
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: 'https://jadwal-shift-production.up.railway.app',
  }));
  const data = `${header}.${payload}`;
  const keyObj = crypto.createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(data), { key: keyObj, dsaEncoding: 'ieee-p1363' });
  return { jwt: `${data}.${b64url(sig)}`, publicKey: keys.publicKey };
}
// Enkripsi payload push aes128gcm (RFC 8291) memakai crypto bawaan Node.
function encryptPushPayload(sub, plaintext) {
  const uaPublic = fromB64url(sub.p256dh);
  const authSecret = fromB64url(sub.auth);
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt,
    Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt,
    Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const padded = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}
function sendPushToUser(userId, payloadObj) {
  let subs = [];
  try { subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id=?').all(userId); } catch { return; }
  for (const sub of subs) {
    try {
      const { jwt, publicKey } = vapidJwt(sub.endpoint);
      const body = encryptPushPayload(sub, JSON.stringify(payloadObj));
      const u = new URL(sub.endpoint);
      const lib = u.protocol === 'http:' ? require('node:http') : require('node:https');
      const req = lib.request(u, {
        method: 'POST', timeout: 10000,
        headers: {
          'Authorization': `vapid t=${jwt}, k=${publicKey}`,
          'TTL': '86400', 'Urgency': 'high',
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          'Content-Length': body.length,
        },
      }, (resp) => {
        resp.resume();
        if (resp.statusCode === 404 || resp.statusCode === 410)
          db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(sub.id);
      });
      req.on('error', () => {});
      req.on('timeout', () => req.destroy());
      req.end(body);
    } catch { /* push gagal tidak boleh mengganggu aplikasi */ }
  }
}
// Buat notifikasi untuk daftar user (unik, hanya yang aktif di toko itu)
// lalu kirim Web Push ke HP mereka yang sudah mengizinkan.
function notifyUsers(storeId, userIds, kind, title, body, tab, dedupeKey) {
  const ids = [...new Set((userIds || []).map(Number).filter(Boolean))];
  for (const uid of ids) {
    const u = db.prepare("SELECT id FROM users WHERE id=? AND store_id=? AND status='active'").get(uid, storeId);
    if (!u) continue;
    try {
      db.prepare(`INSERT INTO notifications (store_id,user_id,kind,title,body,tab,dedupe_key,created_at)
                  VALUES (?,?,?,?,?,?,?,?)`)
        .run(storeId, uid, kind, title, body || '', tab || 'jadwal', dedupeKey || null, now());
    } catch (e) {
      if (dedupeKey && /UNIQUE/i.test(e.message)) continue; // pengingat sama hari ini sudah dibuat
      throw e;
    }
    sendPushToUser(uid, { title, body: body || '', tab: tab || 'jadwal', kind });
  }
}
const managerIds = (storeId, exceptId) => db.prepare(
  "SELECT id FROM users WHERE store_id=? AND role IN ('owner','leader') AND status='active'").all(storeId)
  .map(r => r.id).filter(id => id !== exceptId);
const leaderIds = managerIds; // nama lama: penerima notif pengelola (pemilik + leader)
function userDisplayById(id, viewer) {
  const u = db.prepare('SELECT id,name,display_name,leader_alias FROM users WHERE id=?').get(id);
  return u ? effectiveName(u, viewer) : 'Seseorang';
}
// Pengingat leader: jadwal minggu depan (Senin-Minggu) masih kosong/belum lengkap.
function nextWeekRange() {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7; // Senin=0
  const mon = new Date(d.getTime() - dow * 86400000 + 7 * 86400000);
  const sun = new Date(mon.getTime() + 6 * 86400000);
  const f = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  return { from: f(mon), to: f(sun) };
}
function scheduleReminderInfo(u) {
  if (!u || !isManager(u)) return null;
  const { from, to } = nextWeekRange();
  const active = db.prepare("SELECT COUNT(*) AS n FROM users WHERE store_id=? AND status='active'").get(u.store_id).n;
  const filled = db.prepare(
    'SELECT COUNT(*) AS n FROM assignments WHERE store_id=? AND date>=? AND date<=?')
    .get(u.store_id, from, to).n;
  const total = active * 7;
  if (!active || filled >= total) return null;
  return { from, to, filled, total,
    message: filled === 0
      ? 'Jadwal minggu depan masih kosong. Yuk atur jadwal karyawanmu.'
      : `Jadwal minggu depan baru terisi ${filled} dari ${total} sel. Yuk lengkapi.` };
}
// Buat notif pengingat untuk leader ini, maksimal sekali sehari per minggu tujuan.
function maybeRemindLeader(u) {
  const info = scheduleReminderInfo(u);
  if (!info) return null;
  const today = new Date();
  const dayKey = `${today.getFullYear()}-${today.getMonth() + 1}-${today.getDate()}`;
  notifyUsers(u.store_id, [u.id], 'reminder', 'Pengingat bikin jadwal', info.message, 'jadwal',
    `reminder:${info.from}:${dayKey}`);
  return info;
}

// ---------- request jadwal ----------
const REQ_KINDS = ['libur', 'shift', 'catatan'];
const REQ_VISIBILITIES = ['public', 'leader'];
function scheduleRequestRows(storeId, viewer) {
  return db.prepare(
    `SELECT r.*, u.name AS u_name, u.display_name AS u_display, u.leader_alias AS u_alias, u.role AS u_role,
            s.name AS shift_name, s.start_time AS shift_start, s.color AS shift_color
     FROM schedule_requests r JOIN users u ON u.id=r.user_id
     LEFT JOIN shift_types s ON s.id=r.shift_id
     WHERE r.store_id=? AND (r.visibility<>'leader' OR ?=1 OR r.user_id=?)
     ORDER BY (r.status='pending') DESC, r.date, r.id DESC LIMIT 100`)
    .all(storeId, isManager(viewer) ? 1 : 0, viewer.id)
    .map(r => ({
      id: r.id, date: r.date, kind: r.kind, note: r.note, status: r.status, visibility: r.visibility || 'public',
      user: { id: r.user_id, role: r.u_role,
        displayName: effectiveName({ id: r.user_id, name: r.u_name, display_name: r.u_display, leader_alias: r.u_alias }, viewer) },
      shift: r.shift_id ? { id: r.shift_id, name: r.shift_name || '(shift dihapus)',
        startTime: r.shift_start || '', color: r.shift_color || '#6b7280' } : null,
      isMine: r.user_id === viewer.id,
      canDecide: isManager(viewer) && r.status === 'pending',
      canDelete: r.user_id === viewer.id && r.status === 'pending',
      createdAt: r.created_at,
    }));
}

// ---------- pemulihan sandi leader lewat co-leader ----------
// Kode sekali pakai: verifikasi memakai hash; salinan untuk ditampilkan ke
// co-leader disimpan terenkripsi AES-256-GCM dengan kunci server di database.
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function recoveryKey() {
  let k = appSetting('recovery_key');
  if (!k) { k = crypto.randomBytes(32).toString('hex'); setAppSetting('recovery_key', k); }
  return Buffer.from(k, 'hex');
}
function encryptRecoveryCode(code) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', recoveryKey(), iv);
  const enc = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  return [b64url(iv), b64url(cipher.getAuthTag()), b64url(enc)].join('.');
}
function decryptRecoveryCode(stored) {
  try {
    const [iv, tag, enc] = String(stored).split('.').map(fromB64url);
    const decipher = crypto.createDecipheriv('aes-256-gcm', recoveryKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch { return null; }
}
const recoveryCodeHash = (salt, code) => sha256(`${salt}:${String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')}`);

// ---------- tukar shift ----------
const validRealDate = (d) => {
  if (!validDate(d)) return false;
  const dt = new Date(d + 'T00:00:00Z');
  return !isNaN(dt) && dt.toISOString().slice(0, 10) === d;
};
const SWAP_PENDING = ['waiting_target', 'waiting_leader'];
// Jumlah permintaan tukar yang menunggu tindakan user ini:
// sebagai teman tujuan (waiting_target) atau, untuk leader toko itu,
// persetujuan akhir (waiting_leader). Dipakai badge menu Tukar.
function swapActionCount(u) {
  if (!u) return 0;
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM swap_requests WHERE store_id=? AND (
       (status='waiting_target' AND target_id=?)
       OR (?=1 AND status='waiting_leader'))`)
    .get(u.store_id, u.id, isManager(u) ? 1 : 0);
  return row ? row.n : 0;
}
function swapRow(id, storeId) {
  return db.prepare(
    `SELECT sw.*,
       ru.name AS r_name, ru.display_name AS r_display, ru.leader_alias AS r_alias, ru.status AS r_status,
       tu.name AS t_name, tu.display_name AS t_display, tu.leader_alias AS t_alias, tu.status AS t_status,
       rs.name AS r_shift_name, rs.start_time AS r_shift_start, rs.color AS r_shift_color,
       ts.name AS t_shift_name, ts.start_time AS t_shift_start, ts.color AS t_shift_color
     FROM swap_requests sw
     JOIN users ru ON ru.id=sw.requester_id
     JOIN users tu ON tu.id=sw.target_id
     LEFT JOIN shift_types rs ON rs.id=sw.requester_shift_id
     LEFT JOIN shift_types ts ON ts.id=sw.target_shift_id
     WHERE sw.id=? AND sw.store_id=?`).get(id, storeId) || null;
}
function publicSwap(sw, viewer) {
  const rUser = { id: sw.requester_id, name: sw.r_name, display_name: sw.r_display, leader_alias: sw.r_alias };
  const tUser = { id: sw.target_id, name: sw.t_name, display_name: sw.t_display, leader_alias: sw.t_alias };
  return {
    id: sw.id, status: sw.status,
    requester: { id: sw.requester_id, displayName: effectiveName(rUser, viewer) },
    target: { id: sw.target_id, displayName: effectiveName(tUser, viewer) },
    requesterDate: sw.requester_date, targetDate: sw.target_date,
    requesterShift: { name: sw.r_shift_name || '(shift dihapus)', startTime: sw.r_shift_start || '', color: sw.r_shift_color || '#6b7280' },
    targetShift: { name: sw.t_shift_name || '(shift dihapus)', startTime: sw.t_shift_start || '', color: sw.t_shift_color || '#6b7280' },
    isMine: sw.requester_id === viewer.id,
    isTarget: sw.target_id === viewer.id,
    canTargetDecide: sw.status === 'waiting_target' && sw.target_id === viewer.id,
    canLeaderDecide: sw.status === 'waiting_leader' && isManager(viewer),
    canCancel: SWAP_PENDING.includes(sw.status) && sw.requester_id === viewer.id,
    createdAt: sw.created_at,
  };
}
const assignmentOf = (storeId, userId, date) =>
  db.prepare('SELECT shift_id FROM assignments WHERE store_id=? AND user_id=? AND date=?')
    .get(storeId, userId, date) || null;

function send(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}
const err = (res, code, msg) => send(res, code, { ok: false, error: msg });
const cookieHeader = (token) =>
  `sesi=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 24 * 3600}` +
  (process.env.NODE_ENV === 'production' ? '; Secure' : '');

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (ch) => { data += ch; if (data.length > limit) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

// ---------- rate limit login ----------
function loginLock(key) {
  const row = db.prepare('SELECT * FROM login_attempts WHERE key=?').get(key);
  return row && row.locked_until > now() ? row.locked_until : 0;
}
function loginFail(key) {
  const row = db.prepare('SELECT * FROM login_attempts WHERE key=?').get(key);
  const fails = (row ? row.fails : 0) + 1;
  const locked = fails >= 5 ? now() + 15 * 60 * 1000 : 0;
  db.prepare(`INSERT INTO login_attempts (key,fails,locked_until) VALUES (?,?,?)
              ON CONFLICT(key) DO UPDATE SET fails=excluded.fails, locked_until=excluded.locked_until`)
    .run(key, locked ? 0 : fails, locked);
}
function loginOk(key) { db.prepare('DELETE FROM login_attempts WHERE key=?').run(key); }

// Sandi pemilik aplikasi untuk membaca daftar saran: hanya dari variabel
// lingkungan OWNER_PASSWORD. Bila kosong, halaman saran mati.
function ownerPasswordOk(req) {
  const expected = process.env.OWNER_PASSWORD || '';
  if (!expected) return false;
  const given = String(req.headers['x-owner-password'] || '');
  if (!given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}
function ownerPasswordError(res) {
  if (!process.env.OWNER_PASSWORD)
    return err(res, 503, 'Halaman saran belum aktif. Pemilik aplikasi perlu mengatur variabel OWNER_PASSWORD di server (Railway: Variables) dulu.');
  return err(res, 401, 'Sandi pemilik aplikasi salah.');
}

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  const me = sessionUser(req);
  const needLogin = () => { if (!me) { err(res, 401, 'Silakan masuk dulu.'); return true; } return false; };
  const needLeader = () => {
    if (needLogin()) return true;
    if (!isManager(me)) { err(res, 403, 'Hanya pemilik toko atau leader yang bisa mengubah ini.'); return true; }
    return false;
  };
  let body = {};
  if (method === 'POST') {
    // Upload foto tema (base64 hasil kompres) boleh lebih besar dari body biasa.
    const limit = p === '/api/me/theme-photo' ? 1200000 : 65536;
    try { body = await readBody(req, limit); } catch { return err(res, 400, 'Data tidak valid.'); }
  }

  // status awal: siapa yang sedang masuk (dan tokonya)
  if (p === '/api/state' && method === 'GET') {
    if (me && isManager(me)) maybeRemindLeader(me);
    return send(res, 200, { ok: true, me: me ? publicMe(me) : null, stats: publicStats() });
  }

  // angka pemakai publik anonim: hanya total toko/orang aktif,
  // tanpa nama toko atau nama orang apa pun.
  if (p === '/api/public-stats' && method === 'GET') {
    return send(res, 200, { ok: true, stats: publicStats() });
  }

  // saran & request fitur dari user login mana pun. Yang disimpan hanya
  // isi saran + peran pengirim + tanggal: tanpa nama orang, tanpa nama
  // toko, tanpa id user/toko (desentralisasi, pembuat aplikasi tidak
  // memantau toko orang).
  if (p === '/api/suggestions' && method === 'POST') {
    if (needLogin()) return;
    const text = typeof body.text === 'string' ? body.text.trim().replace(/\s+/g, ' ') : '';
    if (text.length < 3) return err(res, 400, 'Tulis sarannya dulu ya (minimal 3 karakter).');
    if (text.length > 500) return err(res, 400, 'Saran maksimal 500 karakter.');
    const info = db.prepare(
      'INSERT INTO app_suggestions (body,sender_role,status,created_at) VALUES (?,?,\'pending\',?)')
      .run(text, me.role, now());
    return send(res, 200, { ok: true, id: Number(info.lastInsertRowid),
      message: 'Saranmu terkirim. Terima kasih ya!' });
  }

  // daftar saran khusus pemilik aplikasi, dibuka dengan sandi dari
  // variabel lingkungan OWNER_PASSWORD (bukan sandi bawaan di kode).
  // Isinya hanya saran + tanggal + peran pengirim + angka total anonim.
  if (p === '/api/owner/suggestions' && method === 'GET') {
    if (!ownerPasswordOk(req)) return ownerPasswordError(res);
    const rows = db.prepare(
      'SELECT id,body,sender_role,status,created_at,decided_at FROM app_suggestions ORDER BY (status=\'pending\') DESC, id DESC LIMIT 200')
      .all();
    return send(res, 200, { ok: true, stats: publicStats(), suggestions: rows.map(r => ({
      id: r.id, text: r.body, senderRole: r.sender_role, senderRoleLabel: roleLabel(r.sender_role),
      status: r.status, createdAt: r.created_at, decidedAt: r.decided_at })) });
  }
  if (p === '/api/owner/suggestions/decide' && method === 'POST') {
    if (!ownerPasswordOk(req)) return ownerPasswordError(res);
    if (!['done', 'rejected', 'pending'].includes(body.decision))
      return err(res, 400, 'Keputusan tidak valid.');
    const r = db.prepare('SELECT id FROM app_suggestions WHERE id=?').get(body.id);
    if (!r) return err(res, 404, 'Saran tidak ditemukan.');
    db.prepare('UPDATE app_suggestions SET status=?, decided_at=? WHERE id=?')
      .run(body.decision, body.decision === 'pending' ? null : now(), r.id);
    return send(res, 200, { ok: true });
  }

  // buat toko baru: pembuatnya memilih jadi Pemilik Toko atau Leader
  // (bawaan leader agar alur lama tidak berubah); ia pengelola utama toko itu
  if (p === '/api/stores/create' && method === 'POST') {
    if (!validStoreName(body.storeName)) return err(res, 400, 'Nama toko minimal 2 karakter.');
    if (!validName(body.name)) return err(res, 400, 'Nama kamu minimal 2 karakter.');
    const creatorRole = body.creatorRole === undefined ? 'leader' : body.creatorRole;
    if (!['owner', 'leader'].includes(creatorRole))
      return err(res, 400, 'Peran pembuat toko tidak dikenal. Pilih Saya pemilik toko atau Saya leader.');
    if (!validPass(body.password)) return err(res, 400, 'Sandi minimal 4 karakter, boleh sepanjang apa pun.');
    const code = newInviteCode();
    db.exec('BEGIN');
    let userId;
    try {
      const s = db.prepare('INSERT INTO stores (name,invite_code,created_at) VALUES (?,?,?)')
        .run(body.storeName.trim(), code, now());
      const storeId = Number(s.lastInsertRowid);
      const u = db.prepare(
        `INSERT INTO users (store_id,name,name_key,pass_hash,role,status,is_main,created_at)
         VALUES (?,?,?,?,?,'active',1,?)`)
        .run(storeId, body.name.trim(), nameKey(body.name), hashPassword(body.password), creatorRole, now());
      userId = Number(u.lastInsertRowid);
      seedShifts(storeId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const token = createSession(userId);
    return send(res, 200,
      { ok: true, storeName: body.storeName.trim(), inviteCode: formatCode(code), role: creatorRole },
      { 'Set-Cookie': cookieHeader(token) });
  }

  // daftar jadi crew: pakai kode undangan toko -> menunggu persetujuan leader toko itu
  if (p === '/api/register' && method === 'POST') {
    const store = storeByCode(body.storeCode);
    if (!store) return err(res, 404, 'Kode toko tidak ditemukan. Cek lagi kode dari leader-mu.');
    if (!validName(body.name)) return err(res, 400, 'Nama minimal 2 karakter.');
    if (!validPass(body.password)) return err(res, 400, 'Sandi minimal 4 karakter, boleh sepanjang apa pun.');
    if (db.prepare("SELECT id FROM users WHERE store_id=? AND name_key=? AND status NOT IN ('rejected','kicked')")
        .get(store.id, nameKey(body.name)))
      return err(res, 409, 'Nama itu sudah dipakai di toko ini. Pakai nama lain atau hubungi leader.');
    db.prepare("DELETE FROM users WHERE store_id=? AND name_key=? AND status IN ('rejected','kicked')")
      .run(store.id, nameKey(body.name));
    db.prepare(
      `INSERT INTO users (store_id,name,name_key,pass_hash,role,status,is_main,created_at)
       VALUES (?,?,?,?,'crew','pending',0,?)`)
      .run(store.id, body.name.trim(), nameKey(body.name), hashPassword(body.password), now());
    return send(res, 200, { ok: true, storeName: store.name,
      message: `Pendaftaran ke ${store.name} terkirim. Tunggu persetujuan leader ya.` });
  }

  // masuk: kode toko + nama + sandi (nama sama di toko berbeda boleh)
  if (p === '/api/login' && method === 'POST') {
    const key = normalizeCode(body.storeCode) + '|' + nameKey(body.name) + '|' + (req.socket.remoteAddress || '');
    if (loginLock(key)) return err(res, 429, 'Terlalu banyak sandi salah. Coba lagi 15 menit lagi.');
    const store = storeByCode(body.storeCode);
    const u = store
      ? db.prepare('SELECT * FROM users WHERE store_id=? AND name_key=?').get(store.id, nameKey(body.name))
      : null;
    if (!u || !verifyPassword(String(body.password || ''), u.pass_hash)) {
      loginFail(key);
      return err(res, 401, 'Kode toko, nama, atau sandi salah.');
    }
    if (u.status === 'pending') return err(res, 403, 'Akunmu masih menunggu persetujuan leader.');
    if (u.status === 'rejected') return err(res, 403, 'Pendaftaranmu ditolak leader.');
    if (u.status === 'kicked') return err(res, 403, 'Akunmu sudah dikeluarkan. Hubungi leader.');
    loginOk(key);
    const token = createSession(u.id);
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(token) });
  }

  if (p === '/api/logout' && method === 'POST') {
    const cookie = req.headers.cookie || '';
    const m = cookie.match(/(?:^|;\s*)sesi=([a-f0-9]+)/);
    if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(m[1]));
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sesi=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
  }

  // ganti kode undangan toko (leader saja) — kode lama langsung tidak berlaku
  if (p === '/api/store/code/regenerate' && method === 'POST') {
    if (needLeader()) return;
    const code = newInviteCode();
    db.prepare('UPDATE stores SET invite_code=? WHERE id=?').run(code, me.store_id);
    return send(res, 200, { ok: true, inviteCode: formatCode(code) });
  }

  // data jadwal seminggu, hanya toko sendiri
  if (p === '/api/board' && method === 'GET') {
    if (needLogin()) return;
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if (!validDate(from) || !validDate(to)) return err(res, 400, 'Tanggal tidak valid.');
    const users = db.prepare(
      "SELECT id,name,display_name,leader_alias,role,status,is_main FROM users WHERE store_id=? AND status='active' ORDER BY is_main DESC, name COLLATE NOCASE")
      .all(me.store_id);
    const shifts = db.prepare('SELECT * FROM shift_types WHERE store_id=? ORDER BY sort, id').all(me.store_id);
    const assignments = db.prepare(
      'SELECT user_id,date,shift_id FROM assignments WHERE store_id=? AND date>=? AND date<=?')
      .all(me.store_id, from, to);
    const holidays = db.prepare('SELECT date FROM holidays WHERE store_id=? AND date>=? AND date<=?')
      .all(me.store_id, from, to).map(r => r.date);
    const reminder = isManager(me) ? maybeRemindLeader(me) : null;
    return send(res, 200, { ok: true, me: publicMe(me), users: users.map(u => publicUser(u, me)), shifts, assignments, holidays,
      reminder, scheduleRequests: scheduleRequestRows(me.store_id, me) });
  }

  // atur jadwal satu sel (leader saja, karyawan & shift harus toko sendiri)
  if (p === '/api/assignment' && method === 'POST') {
    if (needLeader()) return;
    if (!validDate(body.date)) return err(res, 400, 'Tanggal tidak valid.');
    const target = db.prepare("SELECT id FROM users WHERE id=? AND store_id=? AND status='active'")
      .get(body.userId, me.store_id);
    if (!target) return err(res, 404, 'Karyawan tidak ditemukan di toko ini.');
    if (body.shiftId === null || body.shiftId === 0) {
      db.prepare('DELETE FROM assignments WHERE store_id=? AND user_id=? AND date=?')
        .run(me.store_id, body.userId, body.date);
    } else {
      if (!db.prepare('SELECT id FROM shift_types WHERE id=? AND store_id=?').get(body.shiftId, me.store_id))
        return err(res, 404, 'Shift tidak ditemukan di toko ini.');
      db.prepare(`INSERT INTO assignments (store_id,user_id,date,shift_id) VALUES (?,?,?,?)
                  ON CONFLICT(user_id,date) DO UPDATE SET shift_id=excluded.shift_id`)
        .run(me.store_id, body.userId, body.date, body.shiftId);
    }
    return send(res, 200, { ok: true });
  }

  // libur toko per tanggal (leader saja)
  if (p === '/api/holiday' && method === 'POST') {
    if (needLeader()) return;
    if (!validDate(body.date)) return err(res, 400, 'Tanggal tidak valid.');
    if (body.on) db.prepare('INSERT OR IGNORE INTO holidays (store_id,date) VALUES (?,?)').run(me.store_id, body.date);
    else db.prepare('DELETE FROM holidays WHERE store_id=? AND date=?').run(me.store_id, body.date);
    return send(res, 200, { ok: true });
  }

  // daftar karyawan + permintaan masuk toko sendiri (leader saja)
  if (p === '/api/users' && method === 'GET') {
    if (needLeader()) return;
    const rows = db.prepare(
      "SELECT id,name,display_name,leader_alias,role,status,is_main FROM users WHERE store_id=? AND status IN ('active','pending') ORDER BY status, is_main DESC, name COLLATE NOCASE")
      .all(me.store_id);
    return send(res, 200, { ok: true, users: rows.map(u => publicUser(u, me)),
      store: { name: me.store_name, inviteCode: formatCode(me.store_code) } });
  }

  // leader menambah karyawan manual di tokonya
  if (p === '/api/users/add' && method === 'POST') {
    if (needLeader()) return;
    if (!validName(body.name)) return err(res, 400, 'Nama minimal 2 karakter.');
    if (!validPass(body.password)) return err(res, 400, 'Sandi minimal 4 karakter.');
    const role = ['owner', 'leader', 'crew'].includes(body.role) ? body.role : 'crew';
    if (role === 'owner' && !isOwner(me) && !me.is_main)
      return err(res, 403, 'Hanya pemilik toko atau leader utama yang bisa menambah Pemilik Toko.');
    if (db.prepare("SELECT id FROM users WHERE store_id=? AND name_key=? AND status NOT IN ('rejected','kicked')")
        .get(me.store_id, nameKey(body.name)))
      return err(res, 409, 'Nama itu sudah dipakai di toko ini.');
    db.prepare("DELETE FROM users WHERE store_id=? AND name_key=? AND status IN ('rejected','kicked')")
      .run(me.store_id, nameKey(body.name));
    db.prepare(`INSERT INTO users (store_id,name,name_key,pass_hash,role,status,is_main,created_at)
                VALUES (?,?,?,?,?,'active',0,?)`)
      .run(me.store_id, body.name.trim(), nameKey(body.name), hashPassword(body.password), role, now());
    return send(res, 200, { ok: true });
  }

  // setujui / tolak permintaan masuk toko sendiri
  if (p === '/api/users/approve' && method === 'POST') {
    if (needLeader()) return;
    const u = db.prepare("SELECT * FROM users WHERE id=? AND store_id=? AND status='pending'")
      .get(body.userId, me.store_id);
    if (!u) return err(res, 404, 'Permintaan tidak ditemukan di toko ini.');
    if (body.decision === 'reject') {
      db.prepare("UPDATE users SET status='rejected' WHERE id=?").run(u.id);
    } else {
      const role = ['owner', 'leader', 'crew'].includes(body.decision) ? body.decision : 'crew';
      if (role === 'owner' && !isOwner(me) && !me.is_main)
        return err(res, 403, 'Hanya pemilik toko atau leader utama yang bisa menerima Pemilik Toko.');
      db.prepare("UPDATE users SET status='active', role=? WHERE id=?").run(role, u.id);
    }
    return send(res, 200, { ok: true });
  }

  // ubah peran Pemilik Toko / Leader / Crew.
  // - Leader utama bisa mengangkat karyawan aktif jadi Pemilik Toko.
  // - Pemilik tidak bisa diturunkan orang lain; hanya dirinya sendiri
  //   yang bisa turun jadi Leader, dan hanya bila masih ada pengelola
  //   aktif lain (toko tidak boleh kehilangan pengelola).
  // - Leader utama tidak bisa diturunkan jadi Crew.
  if (p === '/api/users/role' && method === 'POST') {
    if (needLeader()) return;
    const u = db.prepare("SELECT * FROM users WHERE id=? AND store_id=? AND status='active'")
      .get(body.userId, me.store_id);
    if (!u) return err(res, 404, 'Karyawan tidak ditemukan di toko ini.');
    const role = body.role;
    if (!['owner', 'leader', 'crew'].includes(role))
      return err(res, 400, 'Peran tidak dikenal. Pilih Pemilik Toko, Leader, atau Crew.');
    if (u.role === role) return send(res, 200, { ok: true, role });
    const otherManagers = db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE store_id=? AND status='active' AND role IN ('owner','leader') AND id<>?")
      .get(me.store_id, u.id).n;
    if (u.role === 'owner') {
      if (u.id !== me.id)
        return err(res, 403, 'Pemilik Toko tidak bisa diturunkan orang lain.');
      if (role !== 'leader')
        return err(res, 403, 'Pemilik Toko hanya bisa turun jadi Leader dulu.');
      if (!otherManagers)
        return err(res, 403, 'Kamu pemilik satu-satunya dan belum ada leader aktif lain. Angkat leader dulu supaya toko tetap punya pengelola.');
    } else if (role === 'owner') {
      if (!isOwner(me) && !me.is_main)
        return err(res, 403, 'Hanya pemilik toko atau leader utama yang bisa mengangkat Pemilik Toko.');
    } else {
      if (u.is_main && role === 'crew')
        return err(res, 403, 'Leader utama tidak bisa diturunkan jadi Crew.');
      if (u.role === 'leader' && role === 'crew' && !otherManagers)
        return err(res, 403, 'Toko harus tetap punya minimal satu pengelola aktif.');
    }
    db.prepare('UPDATE users SET role=? WHERE id=?').run(role, u.id);
    return send(res, 200, { ok: true, role });
  }

  // kick: tidak bisa login lagi, hilang dari jadwal aktif, sesi dimatikan
  if (p === '/api/users/kick' && method === 'POST') {
    if (needLeader()) return;
    const u = db.prepare('SELECT * FROM users WHERE id=? AND store_id=?').get(body.userId, me.store_id);
    if (!u) return err(res, 404, 'Karyawan tidak ditemukan di toko ini.');
    if (u.role === 'owner') return err(res, 403, 'Pemilik Toko tidak bisa di-kick.');
    if (u.is_main) return err(res, 403, 'Leader utama tidak bisa di-kick.');
    db.prepare("UPDATE users SET status='kicked' WHERE id=?").run(u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    db.prepare(`UPDATE swap_requests SET status='cancelled', updated_at=?
                WHERE store_id=? AND status IN ('waiting_target','waiting_leader')
                  AND (requester_id=? OR target_id=?)`).run(now(), me.store_id, u.id, u.id);
    return send(res, 200, { ok: true });
  }

  // leader mengganti nama tampilan karyawan menurut versinya (alias khusus leader).
  // Hanya tampil di leader; crew itu sendiri dan crew lain tetap melihat
  // nama tampilan pilihan crew tersebut. Kosong = hapus alias.
  if (p === '/api/users/alias' && method === 'POST') {
    if (needLeader()) return;
    if (!validDisplayName(body.alias)) return err(res, 400, 'Nama tampilan maksimal 40 karakter.');
    const u = db.prepare("SELECT * FROM users WHERE id=? AND store_id=? AND status IN ('active','pending')")
      .get(body.userId, me.store_id);
    if (!u) return err(res, 404, 'Karyawan tidak ditemukan di toko ini.');
    if (u.id === me.id) return err(res, 400, 'Namamu sendiri diganti di menu Profil ya.');
    const alias = cleanDisplayName(body.alias);
    db.prepare('UPDATE users SET leader_alias=? WHERE id=?').run(alias || null, u.id);
    return send(res, 200, { ok: true });
  }

  // reset sandi karyawan oleh leader tokonya
  if (p === '/api/users/reset-password' && method === 'POST') {
    if (needLeader()) return;
    if (!validPass(body.password)) return err(res, 400, 'Sandi minimal 4 karakter.');
    const u = db.prepare('SELECT * FROM users WHERE id=? AND store_id=?').get(body.userId, me.store_id);
    if (!u || u.role === 'owner' || u.is_main) return err(res, 403, 'Tidak bisa reset sandi akun ini.');
    db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(hashPassword(body.password), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    return send(res, 200, { ok: true });
  }

  // shift custom toko sendiri: buat / edit / hapus (leader saja)
  if (p === '/api/shifts/save' && method === 'POST') {
    if (needLeader()) return;
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 30) return err(res, 400, 'Nama shift 2-30 karakter.');
    if (!validTime(body.startTime || '') || !validTime(body.endTime || ''))
      return err(res, 400, 'Jam harus format HH:MM, contoh 07:30.');
    if (!validColor(body.color)) return err(res, 400, 'Warna tidak valid.');
    if (body.id) {
      const r = db.prepare('UPDATE shift_types SET name=?,start_time=?,end_time=?,color=? WHERE id=? AND store_id=?')
        .run(name, body.startTime || '', body.endTime || '', body.color, body.id, me.store_id);
      if (!r.changes) return err(res, 404, 'Shift tidak ditemukan di toko ini.');
    } else {
      const max = db.prepare('SELECT COALESCE(MAX(sort),0) AS m FROM shift_types WHERE store_id=?').get(me.store_id).m;
      db.prepare('INSERT INTO shift_types (store_id,name,start_time,end_time,color,sort) VALUES (?,?,?,?,?,?)')
        .run(me.store_id, name, body.startTime || '', body.endTime || '', body.color, max + 1);
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/shifts/delete' && method === 'POST') {
    if (needLeader()) return;
    db.prepare('DELETE FROM assignments WHERE store_id=? AND shift_id=?').run(me.store_id, body.id);
    db.prepare('DELETE FROM shift_types WHERE id=? AND store_id=?').run(body.id, me.store_id);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/shifts' && method === 'GET') {
    if (needLogin()) return;
    return send(res, 200, { ok: true,
      shifts: db.prepare('SELECT * FROM shift_types WHERE store_id=? ORDER BY sort,id').all(me.store_id) });
  }

  // ganti nama tampilan sendiri (nama login tetap untuk masuk).
  // Kosong = hapus, balik tampil memakai nama login.
  if (p === '/api/me/display-name' && method === 'POST') {
    if (needLogin()) return;
    if (!validDisplayName(body.displayName)) return err(res, 400, 'Nama tampilan maksimal 40 karakter.');
    const dn = cleanDisplayName(body.displayName);
    db.prepare('UPDATE users SET display_name=? WHERE id=?').run(dn || null, me.id);
    return send(res, 200, { ok: true, displayName: dn || me.name });
  }

  // ganti tema tampilan sendiri (tersimpan di akun, ikut login di HP lain).
  // Hanya akun sendiri yang berubah; nilai tema ngawur ditolak.
  if (p === '/api/me/theme' && method === 'POST') {
    if (needLogin()) return;
    if (!validTheme(body.theme))
      return err(res, 400, 'Tema tidak dikenal. Pilih Gelap, Terang, Biru Malam, Ungu Senja, Hijau Segar, atau Foto saya.');
    if (body.theme === 'foto' && !me.theme_photo_type)
      return err(res, 400, 'Upload foto tema dulu ya.');
    db.prepare('UPDATE users SET theme=? WHERE id=?').run(body.theme, me.id);
    return send(res, 200, { ok: true, theme: body.theme });
  }

  // upload foto tema sendiri (base64 hasil kompres browser, maks 700KB).
  // Hanya akun sendiri; tipe dicek dari magic bytes, bukan kata pengirim.
  if (p === '/api/me/theme-photo' && method === 'POST') {
    if (needLogin()) return;
    const raw = typeof body.image === 'string' ? body.image.replace(/^data:image\/[a-z+.-]+;base64,/i, '') : '';
    if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw))
      return err(res, 400, 'Foto tidak valid. Pilih foto dari galeri ya.');
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length) return err(res, 400, 'Foto tidak valid. Pilih foto dari galeri ya.');
    if (buf.length > MAX_THEME_PHOTO)
      return err(res, 413, 'Foto terlalu besar (maks 700KB sesudah diperkecil). Coba foto lain ya.');
    const type = detectImageType(buf);
    if (!type) return err(res, 400, 'File itu bukan gambar jpeg/png/webp. Pilih foto dari galeri ya.');
    const at = now();
    db.prepare('UPDATE users SET theme_photo=?, theme_photo_type=?, theme_photo_at=?, theme=? WHERE id=?')
      .run(buf, type, at, 'foto', me.id);
    return send(res, 200, { ok: true, theme: 'foto', photoThemeAt: at, size: buf.length });
  }

  // foto tema hanya untuk pemilik sesi ini; user lain (satu toko pun)
  // tidak bisa mengambil foto orang lain — tidak ada parameter user id.
  if (p === '/api/me/theme-photo' && method === 'GET') {
    if (needLogin()) return;
    const row = db.prepare('SELECT theme_photo, theme_photo_type FROM users WHERE id=?').get(me.id);
    if (!row || !row.theme_photo) return err(res, 404, 'Belum ada foto tema.');
    res.writeHead(200, { 'Content-Type': row.theme_photo_type, 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff' });
    return res.end(row.theme_photo);
  }

  // hapus foto tema sendiri, kembali ke tema Gelap
  if (p === '/api/me/theme-photo/delete' && method === 'POST') {
    if (needLogin()) return;
    db.prepare(`UPDATE users SET theme_photo=NULL, theme_photo_type=NULL, theme_photo_at=NULL,
                theme=CASE WHEN theme='foto' THEN 'gelap' ELSE theme END WHERE id=?`).run(me.id);
    const row = db.prepare('SELECT theme FROM users WHERE id=?').get(me.id);
    return send(res, 200, { ok: true, theme: row.theme });
  }

  // ganti sandi sendiri
  if (p === '/api/me/password' && method === 'POST') {
    if (needLogin()) return;
    if (!verifyPassword(String(body.oldPassword || ''), me.pass_hash))
      return err(res, 401, 'Sandi lama salah.');
    if (!validPass(body.newPassword)) return err(res, 400, 'Sandi baru minimal 4 karakter.');
    db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(hashPassword(body.newPassword), me.id);
    return send(res, 200, { ok: true });
  }

  // ---------- tukar shift ----------
  // daftar permintaan + pilihan untuk formulir ajukan.
  // Leader melihat semua permintaan tokonya (untuk persetujuan akhir);
  // crew hanya yang melibatkan dirinya (sebagai pengaju atau tujuan).
  if (p === '/api/swaps' && method === 'GET') {
    if (needLogin()) return;
    const rows = isManager(me)
      ? db.prepare('SELECT id FROM swap_requests WHERE store_id=? ORDER BY id DESC LIMIT 100').all(me.store_id)
      : db.prepare(`SELECT id FROM swap_requests WHERE store_id=?
                    AND (requester_id=? OR target_id=?) ORDER BY id DESC LIMIT 100`)
          .all(me.store_id, me.id, me.id);
    const swaps = rows.map(r => publicSwap(swapRow(r.id, me.store_id), me));
    // pilihan formulir: jadwal terjadwal (7 hari ke belakang s.d. 90 hari ke depan)
    const colleagues = db.prepare(
      "SELECT id,name,display_name,leader_alias,role FROM users WHERE store_id=? AND status='active' AND id<>? ORDER BY name COLLATE NOCASE")
      .all(me.store_id, me.id)
      .map(u => ({ id: u.id, displayName: effectiveName(u, me), role: u.role }));
    const sched = db.prepare(
      `SELECT a.user_id, a.date, s.name AS shift_name, s.start_time, s.color
       FROM assignments a JOIN shift_types s ON s.id=a.shift_id
       WHERE a.store_id=? AND a.date>=date('now','-7 days') AND a.date<=date('now','+90 days')
       ORDER BY a.date`).all(me.store_id);
    const byUser = {};
    for (const a of sched) (byUser[a.user_id] ||= []).push(
      { date: a.date, shiftName: a.shift_name, startTime: a.start_time, color: a.color });
    return send(res, 200, { ok: true, swaps, swapBadge: swapActionCount(me),
      myAssignments: byUser[me.id] || [],
      colleagues: colleagues.map(c => ({ ...c, assignments: byUser[c.id] || [] })) });
  }

  // ajukan tukar: shift saya di tanggal A <-> shift teman di tanggal B
  // (boleh tanggal sama atau beda hari). Lalu menunggu teman setuju.
  if (p === '/api/swaps/create' && method === 'POST') {
    if (needLogin()) return;
    if (!validRealDate(body.myDate) || !validRealDate(body.targetDate))
      return err(res, 400, 'Tanggal tidak valid.');
    if (Number(body.targetUserId) === me.id)
      return err(res, 400, 'Tidak bisa tukar shift dengan diri sendiri.');
    const target = db.prepare("SELECT id FROM users WHERE id=? AND store_id=? AND status='active'")
      .get(body.targetUserId, me.store_id);
    if (!target) return err(res, 404, 'Karyawan tujuan tidak ditemukan di toko ini.');
    const mine = assignmentOf(me.store_id, me.id, body.myDate);
    if (!mine) return err(res, 400, 'Tanggal pilihanmu belum ada shift terjadwal. Pilih tanggal yang sudah ada shift-nya.');
    const theirs = assignmentOf(me.store_id, target.id, body.targetDate);
    if (!theirs) return err(res, 400, 'Tanggal pilihan temanmu belum ada shift terjadwal. Pilih tanggal yang sudah ada shift-nya.');
    const dup = db.prepare(
      `SELECT id FROM swap_requests WHERE store_id=?
         AND status IN ('waiting_target','waiting_leader')
         AND ((requester_id=? AND target_id=? AND requester_date=? AND target_date=?)
           OR (requester_id=? AND target_id=? AND requester_date=? AND target_date=?))`)
      .get(me.store_id, me.id, target.id, body.myDate, body.targetDate,
           target.id, me.id, body.targetDate, body.myDate);
    if (dup) return err(res, 409, 'Permintaan tukar yang sama masih menunggu. Tunggu selesai atau batalkan dulu yang lama.');
    const info = db.prepare(
      `INSERT INTO swap_requests (store_id,requester_id,target_id,requester_date,target_date,
         requester_shift_id,target_shift_id,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,'waiting_target',?,?)`)
      .run(me.store_id, me.id, target.id, body.myDate, body.targetDate,
           mine.shift_id, theirs.shift_id, now(), now());
    notifyUsers(me.store_id, [target.id], 'swap_request', 'Ada permintaan tukar shift',
      `${userDisplayById(me.id, null)} mengajakmu tukar shift. Buka menu Tukar untuk menjawab.`, 'tukar');
    return send(res, 200, { ok: true, swap: publicSwap(swapRow(Number(info.lastInsertRowid), me.store_id), me) });
  }

  // tahap 1: karyawan tujuan setuju / tolak
  if (p === '/api/swaps/target-decision' && method === 'POST') {
    if (needLogin()) return;
    const sw = swapRow(body.swapId, me.store_id);
    if (!sw) return err(res, 404, 'Permintaan tukar tidak ditemukan di toko ini.');
    if (sw.target_id !== me.id)
      return err(res, 403, 'Hanya karyawan tujuan yang bisa menjawab permintaan ini.');
    if (sw.status !== 'waiting_target')
      return err(res, 409, 'Permintaan ini sudah tidak menunggu jawabanmu.');
    const next = body.decision === 'approve' ? 'waiting_leader' : 'rejected_target';
    db.prepare('UPDATE swap_requests SET status=?, updated_at=? WHERE id=?').run(next, now(), sw.id);
    if (next === 'waiting_leader')
      notifyUsers(me.store_id, leaderIds(me.store_id, me.id), 'swap_leader',
        'Tukar shift menunggu persetujuanmu',
        `${sw.r_name} dan ${sw.t_name} sudah sepakat tukar shift. Buka menu Tukar untuk memutuskan.`, 'tukar');
    else
      notifyUsers(me.store_id, [sw.requester_id, sw.target_id], 'swap_result',
        'Tukar shift ditolak teman',
        `${sw.t_name} menolak permintaan tukar shift. Jadwal tidak berubah.`, 'tukar');
    return send(res, 200, { ok: true, swap: publicSwap(swapRow(sw.id, me.store_id), me) });
  }

  // tahap 2: persetujuan akhir leader toko itu.
  // Jadwal dicek ulang: kalau sudah berubah/dihapus sejak diajukan,
  // persetujuan gagal dan tidak ada yang tertukar.
  if (p === '/api/swaps/leader-decision' && method === 'POST') {
    if (needLeader()) return;
    const sw = swapRow(body.swapId, me.store_id);
    if (!sw) return err(res, 404, 'Permintaan tukar tidak ditemukan di toko ini.');
    if (sw.status !== 'waiting_leader')
      return err(res, 409, 'Permintaan ini belum/tidak lagi menunggu persetujuan leader.');
    if (body.decision !== 'approve') {
      db.prepare("UPDATE swap_requests SET status='rejected_leader', updated_at=? WHERE id=?").run(now(), sw.id);
      notifyUsers(me.store_id, [sw.requester_id, sw.target_id], 'swap_result',
        'Tukar shift ditolak leader',
        'Leader menolak tukar shift kalian. Jadwal tidak berubah.', 'tukar');
      return send(res, 200, { ok: true, swap: publicSwap(swapRow(sw.id, me.store_id), me) });
    }
    if (sw.r_status !== 'active' || sw.t_status !== 'active')
      return err(res, 409, 'Salah satu karyawan sudah tidak aktif. Tukar shift tidak bisa disetujui.');
    const mineNow = assignmentOf(me.store_id, sw.requester_id, sw.requester_date);
    const theirsNow = assignmentOf(me.store_id, sw.target_id, sw.target_date);
    if (!mineNow || mineNow.shift_id !== sw.requester_shift_id ||
        !theirsNow || theirsNow.shift_id !== sw.target_shift_id)
      return err(res, 409, 'Jadwal sudah berubah sejak permintaan diajukan, jadi tukar ini tidak bisa disetujui. Minta pengaju mengajukan ulang.');
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE assignments SET shift_id=? WHERE store_id=? AND user_id=? AND date=?')
        .run(sw.target_shift_id, me.store_id, sw.requester_id, sw.requester_date);
      db.prepare('UPDATE assignments SET shift_id=? WHERE store_id=? AND user_id=? AND date=?')
        .run(sw.requester_shift_id, me.store_id, sw.target_id, sw.target_date);
      db.prepare("UPDATE swap_requests SET status='approved', updated_at=? WHERE id=?").run(now(), sw.id);
      db.exec('COMMIT');
      notifyUsers(me.store_id, [sw.requester_id, sw.target_id], 'swap_result',
        'Tukar shift disetujui',
        'Leader menyetujui tukar shift kalian. Jadwal sudah tertukar.', 'tukar');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 200, { ok: true, swap: publicSwap(swapRow(sw.id, me.store_id), me) });
  }

  // pengaju membatalkan permintaannya selama belum selesai
  if (p === '/api/swaps/cancel' && method === 'POST') {
    if (needLogin()) return;
    const sw = swapRow(body.swapId, me.store_id);
    if (!sw) return err(res, 404, 'Permintaan tukar tidak ditemukan di toko ini.');
    if (sw.requester_id !== me.id)
      return err(res, 403, 'Hanya pengaju yang bisa membatalkan permintaan ini.');
    if (!SWAP_PENDING.includes(sw.status))
      return err(res, 409, 'Permintaan ini sudah selesai, tidak bisa dibatalkan.');
    db.prepare("UPDATE swap_requests SET status='cancelled', updated_at=? WHERE id=?").run(now(), sw.id);
    notifyUsers(me.store_id, [sw.target_id], 'swap_result', 'Tukar shift dibatalkan',
      `${sw.r_name} membatalkan permintaan tukar shift.`, 'tukar');
    return send(res, 200, { ok: true, swap: publicSwap(swapRow(sw.id, me.store_id), me) });
  }


  // ---------- notifikasi ----------
  if (p === '/api/notifications' && method === 'GET') {
    if (needLogin()) return;
    if (isManager(me)) maybeRemindLeader(me);
    const rows = db.prepare(
      'SELECT id,kind,title,body,tab,is_read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50')
      .all(me.id);
    return send(res, 200, { ok: true, unread: unreadNotifCount(me),
      notifications: rows.map(r => ({ id: r.id, kind: r.kind, title: r.title, body: r.body,
        tab: r.tab, read: !!r.is_read, createdAt: r.created_at })) });
  }
  if (p === '/api/notifications/read' && method === 'POST') {
    if (needLogin()) return;
    if (body.id) db.prepare('UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?').run(body.id, me.id);
    else db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=?').run(me.id);
    return send(res, 200, { ok: true, unread: unreadNotifCount(me) });
  }
  // suara notifikasi nyala/mati, tersimpan per akun
  if (p === '/api/me/notif-sound' && method === 'POST') {
    if (needLogin()) return;
    if (typeof body.enabled !== 'boolean') return err(res, 400, 'Pilihan suara tidak valid.');
    db.prepare('UPDATE users SET notif_sound=? WHERE id=?').run(body.enabled ? 1 : 0, me.id);
    return send(res, 200, { ok: true, notifSound: body.enabled });
  }
  // Web Push: kunci publik VAPID + simpan subscription HP user ini
  if (p === '/api/push/public-key' && method === 'GET') {
    if (needLogin()) return;
    return send(res, 200, { ok: true, publicKey: vapidKeys().publicKey });
  }
  if (p === '/api/push/subscribe' && method === 'POST') {
    if (needLogin()) return;
    const sub = body.subscription || {};
    const keys = sub.keys || {};
    let endpointOk = false;
    try { const u = new URL(sub.endpoint); endpointOk = u.protocol === 'https:' && sub.endpoint.length <= 1000; } catch {}
    if (!endpointOk || fromB64url(keys.p256dh).length !== 65 || fromB64url(keys.auth).length < 16)
      return err(res, 400, 'Data notifikasi HP tidak valid.');
    db.prepare(`INSERT INTO push_subscriptions (user_id,endpoint,p256dh,auth,created_at) VALUES (?,?,?,?,?)
                ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,
                  p256dh=excluded.p256dh, auth=excluded.auth`)
      .run(me.id, sub.endpoint, keys.p256dh, keys.auth, now());
    return send(res, 200, { ok: true });
  }
  if (p === '/api/push/unsubscribe' && method === 'POST') {
    if (needLogin()) return;
    db.prepare('DELETE FROM push_subscriptions WHERE user_id=? AND endpoint=?').run(me.id, String(body.endpoint || ''));
    return send(res, 200, { ok: true });
  }

  // ---------- request jadwal (publik terbaca semua; privat hanya leader/co-leader + pembuat) ----------
  if (p === '/api/schedule-requests' && method === 'GET') {
    if (needLogin()) return;
    return send(res, 200, { ok: true, requests: scheduleRequestRows(me.store_id, me) });
  }
  if (p === '/api/schedule-requests/create' && method === 'POST') {
    if (needLogin()) return;
    if (!validRealDate(body.date)) return err(res, 400, 'Tanggal tidak valid.');
    if (!REQ_KINDS.includes(body.kind))
      return err(res, 400, 'Jenis request tidak dikenal. Pilih Minta libur, Minta shift tertentu, atau Catatan.');
    const note = typeof body.note === 'string' ? body.note.trim().replace(/\s+/g, ' ') : '';
    if (note.length > 200) return err(res, 400, 'Keterangan maksimal 200 karakter.');
    let shiftId = null;
    if (body.kind === 'shift') {
      const sh = db.prepare('SELECT id,name FROM shift_types WHERE id=? AND store_id=?').get(body.shiftId, me.store_id);
      if (!sh) return err(res, 404, 'Shift tidak ditemukan di toko ini.');
      shiftId = sh.id;
    }
    if (body.kind === 'catatan' && !note) return err(res, 400, 'Isi keterangan request-nya dulu ya.');
    const visibility = body.visibility === undefined ? 'public' : body.visibility;
    if (!REQ_VISIBILITIES.includes(visibility))
      return err(res, 400, 'Privasi request tidak dikenal. Pilih Semua orang bisa baca atau Hanya leader & co-leader.');
    const info = db.prepare(
      `INSERT INTO schedule_requests (store_id,user_id,date,kind,shift_id,note,status,visibility,created_at,updated_at)
       VALUES (?,?,?,?,?,?,'pending',?,?,?)`)
      .run(me.store_id, me.id, body.date, body.kind, shiftId, note, visibility, now(), now());
    const kindLabel = body.kind === 'libur' ? 'minta libur' : body.kind === 'shift' ? 'minta shift tertentu' : 'menulis catatan jadwal';
    // Notif hanya untuk leader lain agar tidak berisik untuk semua crew.
    notifyUsers(me.store_id, leaderIds(me.store_id, me.id), 'schedule_request',
      'Ada request jadwal baru',
      `${userDisplayById(me.id, null)} ${kindLabel} tanggal ${body.date}. Buka menu Jadwal untuk melihat.`, 'jadwal');
    return send(res, 200, { ok: true, id: Number(info.lastInsertRowid),
      requests: scheduleRequestRows(me.store_id, me) });
  }
  if (p === '/api/schedule-requests/decide' && method === 'POST') {
    if (needLeader()) return;
    if (!['done', 'rejected'].includes(body.decision)) return err(res, 400, 'Keputusan tidak valid.');
    const r = db.prepare('SELECT * FROM schedule_requests WHERE id=? AND store_id=?').get(body.id, me.store_id);
    if (!r) return err(res, 404, 'Request tidak ditemukan di toko ini.');
    if (r.status !== 'pending') return err(res, 409, 'Request ini sudah diputuskan.');
    db.prepare('UPDATE schedule_requests SET status=?, decided_by=?, updated_at=? WHERE id=?')
      .run(body.decision, me.id, now(), r.id);
    notifyUsers(me.store_id, [r.user_id], 'schedule_request',
      body.decision === 'done' ? 'Request jadwalmu sudah diatur' : 'Request jadwalmu ditolak',
      `Request tanggal ${r.date} ${body.decision === 'done' ? 'sudah diatur leader' : 'ditolak leader'}.`, 'jadwal');
    return send(res, 200, { ok: true, requests: scheduleRequestRows(me.store_id, me) });
  }
  if (p === '/api/schedule-requests/delete' && method === 'POST') {
    if (needLogin()) return;
    const r = db.prepare('SELECT * FROM schedule_requests WHERE id=? AND store_id=?').get(body.id, me.store_id);
    if (!r) return err(res, 404, 'Request tidak ditemukan di toko ini.');
    if (r.user_id !== me.id) return err(res, 403, 'Hanya pembuat request yang bisa menghapusnya.');
    if (r.status !== 'pending') return err(res, 409, 'Request yang sudah diputuskan tidak bisa dihapus.');
    db.prepare('DELETE FROM schedule_requests WHERE id=?').run(r.id);
    return send(res, 200, { ok: true, requests: scheduleRequestRows(me.store_id, me) });
  }

  // ---------- pemulihan sandi leader lewat co-leader ----------
  // Jawaban layar selalu sama, tidak membocorkan akun ada/tidak atau
  // toko punya co-leader/tidak. Kode hanya muncul di akun leader lain
  // toko yang sama; tanpa email/WA.
  if (p === '/api/recovery/request' && method === 'POST') {
    const generic = { ok: true,
      message: 'Kalau akun leader/pemilik itu ada dan tokonya punya pengelola lain, kode pemulihan akan muncul di akun pengelola lain itu. Minta kodenya langsung ke dia ya.' };
    const store = storeByCode(body.storeCode);
    const u = store
      ? db.prepare("SELECT * FROM users WHERE store_id=? AND name_key=? AND role IN ('owner','leader') AND status='active'")
          .get(store.id, nameKey(body.name))
      : null;
    if (!u) return send(res, 200, generic);
    const others = leaderIds(store.id, u.id);
    if (!others.length) return send(res, 200, generic); // cuma satu pengelola: tidak ada yang bisa memberi kode
    // Permintaan baru membatalkan kode lama yang belum dipakai untuk akun ini.
    db.prepare('UPDATE password_recovery SET used_at=? WHERE user_id=? AND used_at IS NULL').run(now(), u.id);
    let code = '';
    for (let i = 0; i < 6; i++) code += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    const salt = crypto.randomBytes(8).toString('hex');
    db.prepare(`INSERT INTO password_recovery
        (store_id,user_id,code_hash,code_enc,attempts,expires_at,created_at)
       VALUES (?,?,?,?,0,?,?)`)
      .run(store.id, u.id, `${salt}$${recoveryCodeHash(salt, code)}`,
           encryptRecoveryCode(code), now() + 30 * 60 * 1000, now());
    notifyUsers(store.id, others, 'recovery', 'Ada permintaan pemulihan sandi',
      `${userDisplayById(u.id, null)} lupa sandi. Kode pemulihannya ada di menu Karyawan/Profil kamu. Berikan langsung ke dia ya.`,
      'karyawan');
    return send(res, 200, generic);
  }
  // Kode pemulihan yang menunggu, hanya untuk leader lain toko yang sama.
  if (p === '/api/recovery/pending' && method === 'GET') {
    if (needLeader()) return;
    const rows = db.prepare(
      `SELECT pr.id, pr.user_id, pr.code_enc, pr.expires_at, u.name, u.display_name, u.leader_alias
       FROM password_recovery pr JOIN users u ON u.id=pr.user_id
       WHERE pr.store_id=? AND pr.user_id<>? AND pr.used_at IS NULL AND pr.expires_at>?
       ORDER BY pr.id DESC`).all(me.store_id, me.id, now());
    return send(res, 200, { ok: true, pending: rows.map(r => ({
      id: r.id, userId: r.user_id,
      displayName: effectiveName({ id: r.user_id, name: r.name, display_name: r.display_name, leader_alias: r.leader_alias }, me),
      code: decryptRecoveryCode(r.code_enc), expiresAt: r.expires_at })) });
  }
  if (p === '/api/recovery/reset' && method === 'POST') {
    const failMsg = 'Kode pemulihan salah, sudah kedaluwarsa, atau sudah dipakai. Minta kode baru ke co-leader-mu.';
    if (!validPass(body.newPassword)) return err(res, 400, 'Sandi baru minimal 4 karakter, boleh sepanjang apa pun.');
    const store = storeByCode(body.storeCode);
    const u = store
      ? db.prepare("SELECT * FROM users WHERE store_id=? AND name_key=? AND role IN ('owner','leader') AND status='active'")
          .get(store.id, nameKey(body.name))
      : null;
    if (!u) return err(res, 400, failMsg);
    const rec = db.prepare(
      'SELECT * FROM password_recovery WHERE user_id=? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(u.id);
    if (!rec || rec.expires_at <= now()) {
      if (rec) db.prepare('UPDATE password_recovery SET used_at=? WHERE id=?').run(now(), rec.id);
      return err(res, 400, failMsg);
    }
    const [salt, hash] = String(rec.code_hash).split('$');
    const given = recoveryCodeHash(salt, body.code);
    const okCode = hash && given.length === hash.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(hash));
    if (!okCode) {
      const attempts = rec.attempts + 1;
      db.prepare('UPDATE password_recovery SET attempts=?, used_at=? WHERE id=?')
        .run(attempts, attempts >= 5 ? now() : null, rec.id);
      return err(res, 400, attempts >= 5
        ? 'Kode salah 5 kali, kode ini hangus. Minta kode baru ke co-leader-mu.' : failMsg);
    }
    db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(hashPassword(body.newPassword), u.id);
    db.prepare('UPDATE password_recovery SET used_at=? WHERE id=?').run(now(), rec.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id); // sesi lama dimatikan
    notifyUsers(store.id, leaderIds(store.id, u.id), 'recovery', 'Sandi pengelola sudah diganti',
      `${userDisplayById(u.id, null)} sudah mengganti sandinya lewat kode pemulihan.`, 'karyawan');
    return send(res, 200, { ok: true, message: 'Sandi berhasil diganti. Silakan masuk pakai sandi baru.' });
  }

  return err(res, 404, 'Tidak ditemukan.');
}


// ---------- PWA: manifest + ikon + service worker (bisa diinstal) ----------
// Semua ditanam di file ini supaya upload tetap cukup server.js saja.
// Ikon pilihan El (kalender biru S1/S2/OFF + jam) diolah jadi PNG 192/512
// berlatar biru penuh (sudut hitam aslinya dibuang, konten di zona aman
// maskable), dikompres palet 128 warna, lalu ditanam base64 di bawah.
const ICON_192_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAMAAABlApw1AAABgFBMVEX///3//vb/+vT8+ff+9/H89/H99/D79/L/9vP+9vT+9vP+' +
  '9vL89vH89O/38e/t5N/a3O/Z1+/2zG3+xz7+vTv/uzr+uzr+uzn+uzf7uzv6tzfW1+6+vtOumZ1pjPtsh+1kh/1ihvyndu+BeMBZ' +
  'gf5Zf/xZfvtYgP1Yfv9Yfv1YfvxYfvtYfvpYffxXfv1XffxXfftWfftWffpXfP1XfPtWfPtWfPhWe/tVfPtVe/tUevpSefpRePpQ' +
  'dvdOdPdLc/lJcfhIb/hFb/c2dPxWattCavY/aPY+Z/U8ZfU7ZPU5Y/Y5YvM3ZPw4YvU3YfU4YfQ3YfQ3YfM3YPc3YPQ4YPI2Yvk2' +
  'YPc2YPQ2YPM1Yvo1Yfo1Yfg1YfY1YPg0Yfk0YPc0YPUvZfk2X/Y1X/c1X/Q1XvU4X/I3X/M3X/I2X/M1X/M2XvM8Xt40X/gyXvYz' +
  'XvIzXOpTVX4vV+M8So8zMksnTuAlRL8gKWAeH0AbHDwaGTkXGToWFjUVFC8REzMLDC1kHXwQAAAr/klEQVR42u2d+VsaydbHm0VQ' +
  'lgaXuLBNHDWZZJKYd3InM1k0y4yTRIk3LogsAiE6Qbh0C0HZGvjX33NOVW+ASub+lOfmPIksGv1+qs5W1dVGWPnGTfj5G7fvAN8B' +
  '/ucBHn7j9h3gO8D/PMD/feMm/PqN23eAbwLgF/bweG1t7THamm6mFyZ7vFatVs/O1A/wUNXs7MzwQrf/bGy8fr2+9ph+2u8jAvw+' +
  'mqHyX355+NOyZj8ZnptM/cSLg93YZoz+gMWY7YLRe+pzfBnDh92DXCyWSsuHW282Xq4/HVHX76MBgPqfSdude/fu/Xz3Dtjt23fu' +
  '3IVeBNYU8Pc2PvzMlhjwCfh49/674odtsA87W1s7OzvsOfxBo2fxeHz7QxxexeEz8cPDw2KpVCoeH0Sj0YOdN6/XRwR4co39/gTU' +
  '3wfx9249fHj3zs8/37p1FwwA7t66dcu8OoKXt8Ee3LkDn3khx+MkGg0APuztgU6UTcYA4nv4HD5D7xXRDk+LxVIqGvvwZh1++tPr' +
  '9F0LAPpvLS/TEJtsmT2ow04G8/LTT3fI7j7aOuba0HZ29vc/74HF+2yPGSEZ3obZOIgeIsJ/BfA7yr+9fPvhfRxqmAVSjA9c/srP' +
  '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' +
  'v2MmAAAAAElFTkSuQmCC';
const ICON_512_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAMAAADDpiTIAAABgFBMVEX+/Pn+9/P+9/H99/H++O/8+fP89/P89/H89+/6+fT+9vX/' +
  '9vP+9vP+9vH/9PH89O/t5ujzzX3+wD3+vTn/uzn+uzn8uzn9vDb8uTnZ2u/Y2e7Y2ezW2e/HxdhyielliPxkh/1ihvykc/qjd+Bb' +
  'fvVYgP1Yfv5Yfv1YfvxYfvtYfvpYfPxXfvxXffxXfftWfftXfvlXfP5XfPtWfPtWfPhWe/xVfPtVe/tTevpSefpTefZRePpPdvlN' +
  'dflQdO9Lc/lJcfhIb/hDb/g2dfxMa+hBavZAaPY+Z/Y8ZfU7ZPU7ZfE6Y/U5YvM4YvU3YfU4YfQ3YfQ3YfM3YPc3YPQ4YPI2Yvg1' +
  'Yfs2Yfg1Yfg1YfYzYvY2YPg2YPQ1YPo0YPc0YPUyYPg0YPE3X/U2X/Y1Xvg1X/Q1XvRAXtk3X/M3X/I3XvI3Xu42XvI1X/M1XvA0' +
  'X/k0XvMzX/UxXvQ8WMpSVHooTt4nStcvNmghIT8aHkEZGToZGTUWGDcXFzYYFTYREjFJhd4aAAC5wElEQVR42u2diUNT19LAs28k' +
  'JOy7y4fi3kqrtrUtrX1aFZf3RBIhEpJLQlACWS5o9uRf/2bmnLvfGxJI1L7HqUUIYTHzO7OdOTO26+frf3rZbpyv/+l1DsA5AOfr' +
  'HIDzdQ7A+ToH4HydA3C+zgE4X+cAnK9zAM7XOQDn6xyA83UOwPk6B+B8/TcDcPt8/U8v23fn6396nQNwDsD5OgfgfJ0DcL7OAThf' +
  '5wCcr3MAztc5AOfrHIDzdQ7A+ToH4HydA3C+/ssB+P58/U+vcwDOAThf/9MA/Hi+/qfXOQDnAJyvcwDO1zkA5+scgPN1DsD5Ogfg' +
  'fJ0DcL7OAfgC6+HDlZXHjx/j/7iO/rfWHv9nP155+PDhvf8xAO6h6PHPFVw3lm5euXv1xHWZLbNHr/a0Lv8aj8XjsS+1ouqlPPr3' +
  'E1yPZAyAg68DwIMvvED2K/ivvXfv++8e3F5eWrpz++q167dwsbd83bj1A6z70sPXr9+4cYM1N1WeAuvmTX7JkT0kNUC9ZVj38fvQ' +
  'Z649ye3k2Fpfpzfr+D+9zx7kH8iPGNY6/cnpn2P9BeqVp7V+IOTzwlY0+nx19SmgwCn40uJ48EUBuEfSB9nfvPr993fvLC/fWrqz' +
  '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' +
  'RK5CYII=';
const iconCache = new Map();
function iconPng(size) {
  if (!iconCache.has(size)) iconCache.set(size, Buffer.from(size === 192 ? ICON_192_B64 : ICON_512_B64, 'base64'));
  return iconCache.get(size);
}
const manifestJson = JSON.stringify({
  name: 'Jadwal Shift',
  short_name: 'Jadwal Shift',
  description: 'Pengatur jadwal shift karyawan: leader mengatur, crew melihat, bisa tukar shift.',
  lang: 'id',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait',
  background_color: '#375ff4',
  theme_color: '#375ff4',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
});
// Service worker: syarat instal Chrome. Strategi aman untuk data jadwal:
// /api/* TIDAK PERNAH di-cache (selalu jaringan), navigasi network-first
// tanpa menyimpan halaman, hanya ikon+manifest yang di-cache.
const serviceWorkerJs = [
  "const CACHE = 'jadwal-shift-ikon-v3';",
  "const STATIC = ['/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];",
  "self.addEventListener('install', (e) => {",
  "  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(STATIC)).then(() => self.skipWaiting()));",
  "});",
  "self.addEventListener('activate', (e) => {",
  "  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));",
  "});",
  "self.addEventListener('fetch', (e) => {",
  "  const url = new URL(e.request.url);",
  "  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/')) return; // data: selalu jaringan, tidak di-cache",
  "  if (e.request.mode === 'navigate') { e.respondWith(fetch(e.request)); return; } // halaman: network-first, tidak disimpan",
  "  if (STATIC.includes(url.pathname)) {",
  "    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));",
  "  }",
  "});",
  "self.addEventListener('push', (e) => {",
  "  let data = {};",
  "  try { data = e.data ? e.data.json() : {}; } catch { data = { title: 'Jadwal Shift', body: e.data ? e.data.text() : '' }; }",
  "  e.waitUntil(self.registration.showNotification(data.title || 'Jadwal Shift', {",
  "    body: data.body || '', icon: '/icon-192.png', badge: '/icon-192.png',",
  "    vibrate: [200, 100, 200], data: { tab: data.tab || 'jadwal' },",
  "  }));",
  "});",
  "self.addEventListener('notificationclick', (e) => {",
  "  e.notification.close();",
  "  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {",
  "    for (const c of list) { if ('focus' in c) return c.focus(); }",
  "    return clients.openWindow('/');",
  "  }));",
  "});",
  "",
].join('\n');

// ---------- static ----------
// Halaman aplikasi (HTML+CSS+JS) ditanam langsung di file ini sebagai
// string JSON per baris, supaya aplikasi cukup 2 file untuk di-upload:
// server.js + package.json. Isinya sama persis dengan public/index.html lama.
const indexHtml = [
  "<!doctype html>",
  "<html lang=\"id\" data-theme=\"gelap\">",
  "<head>",
  "<meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">",
  "<title>Jadwal Shift</title>",
  "<meta name=\"theme-color\" content=\"#375ff4\">",
  "<link rel=\"manifest\" href=\"/manifest.webmanifest\">",
  "<link rel=\"icon\" type=\"image/png\" sizes=\"192x192\" href=\"/icon-192.png\">",
  "<link rel=\"apple-touch-icon\" href=\"/icon-192.png\">",
  "<meta name=\"mobile-web-app-capable\" content=\"yes\">",
  "<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">",
  "<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">",
  "<style>",
  "  /* Tema tampilan per user: Gelap / Terang / Biru Malam / Ungu Senja /",
  "     Hijau Segar / Foto saya. Badge shift custom tetap warna leader. */",
  "  :root, html[data-theme=\"gelap\"]{",
  "    --bg:#0a1210; --bg-grad:linear-gradient(165deg,#10201a,#070d0b 70%);",
  "    --card:#16241e; --input:#0f1b16; --border:#274238; --border2:#35584a;",
  "    --text:#eef6f1; --muted:#a7c2b4; --label:#d2e4da; --accent:#2dd4bf; --btn:#0d9488;",
  "    --header:linear-gradient(135deg,#0f766e,#0b4f4a); --header-text:#fff;",
  "    --nav-bg:#0d1814; --nav-text:#93b3a3; --table-bg:#101d17; --row:#22382e;",
  "    --secondary:#1e352b; --secondary-text:#dcf2e7; --code-bg:#0f1b16; --code-text:#5eead4;",
  "    --error:#fca5a5; --ok:#6ee7b7; --today:rgba(45,212,191,.18); --sheet:#16241e;",
  "    --empty:#71907f; --shadow:0 8px 22px rgba(0,0,0,.4); --own:rgba(45,212,191,.12);",
  "  }",
  "  html[data-theme=\"terang\"]{",
  "    --bg:#fff6ea; --bg-grad:linear-gradient(165deg,#fffaf1,#ffeeda 75%);",
  "    --card:#ffffff; --input:#fff8ef; --border:#f0ddc4; --border2:#e2c69e;",
  "    --text:#352416; --muted:#82664e; --label:#5c4230; --accent:#c2410c; --btn:#ea580c;",
  "    --header:linear-gradient(135deg,#ea580c,#d97706); --header-text:#fff;",
  "    --nav-bg:#ffffff; --nav-text:#82664e; --table-bg:#fffaf2; --row:#f3e4cf;",
  "    --secondary:#ffedd5; --secondary-text:#9a3412; --code-bg:#fff7ed; --code-text:#c2410c;",
  "    --error:#b91c1c; --ok:#15803d; --today:rgba(234,88,12,.14); --sheet:#ffffff;",
  "    --empty:#b39476; --shadow:0 8px 22px rgba(146,84,20,.14); --own:rgba(234,88,12,.10);",
  "  }",
  "  html[data-theme=\"biru\"]{",
  "    --bg:#081226; --bg-grad:linear-gradient(165deg,#0d1d42,#060d20 75%);",
  "    --card:#14224a; --input:#0c1836; --border:#2a3f78; --border2:#3a55a0;",
  "    --text:#eef3ff; --muted:#a9bce8; --label:#cfdcff; --accent:#38bdf8; --btn:#2563eb;",
  "    --header:linear-gradient(135deg,#1d4ed8,#0284c7); --header-text:#fff;",
  "    --nav-bg:#0a1734; --nav-text:#93a9dd; --table-bg:#0f1c3d; --row:#24366b;",
  "    --secondary:#1d2f63; --secondary-text:#dbeafe; --code-bg:#0c1836; --code-text:#7dd3fc;",
  "    --error:#fca5a5; --ok:#6ee7b7; --today:rgba(56,189,248,.22); --sheet:#14224a;",
  "    --empty:#7d93c9; --shadow:0 8px 22px rgba(0,0,0,.5); --own:rgba(56,189,248,.13);",
  "  }",
  "  html[data-theme=\"ungu\"]{",
  "    --bg:#1a0f28; --bg-grad:linear-gradient(165deg,#2b1547,#140a22 75%);",
  "    --card:#2b1a44; --input:#211336; --border:#4c2d75; --border2:#65409a;",
  "    --text:#f7f0ff; --muted:#cdb2ea; --label:#e7d7fb; --accent:#f0abfc; --btn:#9333ea;",
  "    --header:linear-gradient(135deg,#7e22ce,#db2777); --header-text:#fff;",
  "    --nav-bg:#1e1133; --nav-text:#bfa3e3; --table-bg:#24153c; --row:#3d2763;",
  "    --secondary:#3a2160; --secondary-text:#f3e8ff; --code-bg:#211336; --code-text:#f0abfc;",
  "    --error:#fda4af; --ok:#6ee7b7; --today:rgba(232,121,249,.20); --sheet:#2b1a44;",
  "    --empty:#a586cc; --shadow:0 8px 22px rgba(0,0,0,.5); --own:rgba(232,121,249,.13);",
  "  }",
  "  html[data-theme=\"hijau\"]{",
  "    --bg:#e9f9ef; --bg-grad:linear-gradient(165deg,#f2fdf6,#d9f5e3 80%);",
  "    --card:#ffffff; --input:#f0fdf4; --border:#bfe8cd; --border2:#93d6ab;",
  "    --text:#12352a; --muted:#4f7a68; --label:#2c5747; --accent:#047857; --btn:#059669;",
  "    --header:linear-gradient(135deg,#047857,#059669); --header-text:#fff;",
  "    --nav-bg:#ffffff; --nav-text:#4f7a68; --table-bg:#f4fdf7; --row:#d3efdd;",
  "    --secondary:#dcfce7; --secondary-text:#166534; --code-bg:#f0fdf4; --code-text:#047857;",
  "    --error:#b91c1c; --ok:#15803d; --today:rgba(5,150,105,.15); --sheet:#ffffff;",
  "    --empty:#84ad97; --shadow:0 8px 22px rgba(5,90,60,.14); --own:rgba(5,150,105,.10);",
  "  }",
  "  html[data-theme=\"foto\"]{",
  "    --bg:#0a1210; --bg-grad:linear-gradient(165deg,rgba(10,18,16,.25),rgba(7,13,11,.45));",
  "    --card:rgba(15,26,21,.86); --input:rgba(10,18,15,.88); --border:rgba(140,190,168,.4); --border2:rgba(160,210,188,.55);",
  "    --text:#f2f8f4; --muted:#c2d8cb; --label:#e2efe7; --accent:#5eead4; --btn:#0d9488;",
  "    --header:linear-gradient(135deg,rgba(15,118,110,.88),rgba(11,79,74,.88)); --header-text:#fff;",
  "    --nav-bg:rgba(11,20,16,.92); --nav-text:#a9c8b8; --table-bg:rgba(13,24,19,.82); --row:rgba(140,190,168,.28);",
  "    --secondary:rgba(30,53,43,.92); --secondary-text:#e6f6ee; --code-bg:rgba(10,18,15,.9); --code-text:#5eead4;",
  "    --error:#fca5a5; --ok:#6ee7b7; --today:rgba(45,212,191,.28); --sheet:rgba(18,30,24,.97);",
  "    --empty:#9dbca9; --shadow:0 8px 22px rgba(0,0,0,.55); --own:rgba(45,212,191,.16);",
  "  }",
  "  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}",
  "  body{margin:0;font-family:system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;background:var(--bg-grad,var(--bg));background-attachment:fixed;color:var(--text);transition:background .2s,color .2s;min-height:100vh}",
  "  html[data-theme=\"foto\"] body::before{content:\"\";position:fixed;inset:-24px;z-index:-1;background-image:var(--photo-url);background-size:cover;background-position:center;filter:blur(7px) brightness(.52) saturate(1.05)}",
  "  header,main{position:relative}",
  "  header{background:var(--header);color:var(--header-text);padding:18px 16px 14px;border-radius:0 0 20px 20px;box-shadow:var(--shadow)}",
  "  header h1{margin:0;font-size:24px;letter-spacing:.2px}",
  "  header .sub{opacity:.88;font-size:14px;margin-top:2px}",
  "  main{padding:12px 10px 96px;max-width:760px;margin:0 auto}",
  "  .card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:16px;margin-bottom:14px;box-shadow:var(--shadow)}",
  "  .card h2{margin:0 0 6px;font-size:18px}",
  "  .muted{color:var(--muted);font-size:14px;line-height:1.45}",
  "  label{display:block;font-size:14px;margin:12px 0 6px;color:var(--label)}",
  "  input,select{width:100%;padding:13px;border-radius:12px;border:1px solid var(--border2);background:var(--input);color:var(--text);font-size:16px}",
  "  .passwrap{position:relative}",
  "  .passwrap button{position:absolute;right:6px;top:50%;transform:translateY(-50%);background:none;border:none;color:var(--muted);font-size:20px;padding:8px;cursor:pointer}",
  "  .btn{display:block;width:100%;padding:14px;border:none;border-radius:14px;background:var(--btn);color:#fff;font-size:16px;font-weight:700;cursor:pointer;margin-top:16px}",
  "  .btn:active{opacity:.85}",
  "  .btn.secondary{background:var(--secondary);color:var(--secondary-text)}",
  "  .btn.danger{background:#b91c1c}",
  "  .btn.small{display:inline-block;width:auto;padding:9px 14px;font-size:14px;margin:4px 4px 0 0}",
  "  .error{color:var(--error);font-size:14px;margin-top:10px;min-height:18px}",
  "  .okmsg{color:var(--ok);font-size:14px;margin-top:10px}",
  "  .link{background:none;border:none;color:var(--accent);font-size:15px;cursor:pointer;padding:10px 0;text-decoration:underline}",
  "  .weeknav{display:flex;align-items:center;justify-content:space-between;gap:8px}",
  "  .weeknav button{background:rgba(255,255,255,.16);color:#fff;border:none;width:42px;height:42px;border-radius:50%;font-size:20px;cursor:pointer;flex:none}",
  "  .weeknav .range{font-weight:700;text-align:center;font-size:16px}",
  "  .weeknav .thisweek{background:rgba(255,255,255,.18);border:none;color:#fff;border-radius:999px;padding:4px 14px;font-size:13px;font-weight:700;cursor:pointer;margin-top:5px;text-decoration:none}",
  "  .todaycard{display:flex;align-items:center;gap:14px}",
  "  .todaycard .grow{flex:1}",
  "  .todaybadge{display:inline-block;padding:10px 16px;border-radius:14px;color:#fff;font-weight:800;font-size:16px;text-shadow:0 1px 2px rgba(0,0,0,.35);box-shadow:var(--shadow);white-space:nowrap}",
  "  .legend{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:2px 0 12px}",
  "  .legend .legendtitle{font-size:13px;font-weight:700;color:var(--muted);margin-right:2px}",
  "  .badge{display:inline-block;padding:6px 12px;border-radius:999px;color:#fff;font-size:13px;font-weight:700;text-shadow:0 1px 2px rgba(0,0,0,.35)}",
  "  .avatar{flex:none;width:34px;height:34px;border-radius:50%;background:#ea580c;color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:15px}",
  "  .schedwrap{border:1px solid var(--border);border-radius:16px;background:var(--table-bg);box-shadow:var(--shadow);padding:8px 4px 4px;overflow:hidden}",
  "  table.sched{width:100%;border-collapse:separate;border-spacing:0;table-layout:fixed}",
  "  .sched th,.sched td{padding:4px 2px;vertical-align:middle}",
  "  .sched thead th{border-bottom:1px solid var(--row);padding:2px 2px 7px;text-align:center}",
  "  .sched thead th.who{text-align:left;font-size:12px;font-weight:800;color:var(--muted);padding-left:4px}",
  "  .sched tbody td{border-bottom:1px solid var(--row)}",
  "  .sched tbody tr:last-child td{border-bottom:none}",
  "  .sched tr.ownrow td{background:var(--own)}",
  "  .sched th.today,.sched td.today{background:var(--today)}",
  "  .sched th.holiday .daynum{color:#d97706}",
  "  .whocell{display:flex;align-items:center;gap:5px;min-width:0;padding-left:2px}",
  "  .whocell .avatar{width:23px;height:23px;font-size:11.5px}",
  "  .whotext{min-width:0}",
  "  .whoname{display:block;font-size:11.5px;font-weight:800;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  "  .whorole{display:block;font-size:9.5px;color:var(--muted);line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  "  .dayhead{display:block;width:100%;background:none;border:none;color:var(--text);padding:0;text-align:center;font-family:inherit}",
  "  button.dayhead{cursor:pointer}",
  "  .dayhead .dayname{display:block;font-size:10px;font-weight:800;letter-spacing:.4px;text-transform:uppercase;color:var(--muted)}",
  "  .dayhead .daynum{display:block;font-size:16px;font-weight:800;line-height:1.2}",
  "  .daypill{display:block;font-size:8px;font-weight:800;border-radius:999px;padding:1px 1px;margin-top:2px;background:var(--btn);color:#fff;white-space:nowrap;overflow:hidden}",
  "  .daypill.hol{background:#92400e;color:#fde68a}",
  "  .shiftcell{display:block;width:100%;min-width:0;border:none;border-radius:8px;padding:5px 1px;color:#fff;font-family:inherit;line-height:1.2;text-align:center;text-shadow:0 1px 2px rgba(0,0,0,.4);box-shadow:0 2px 6px rgba(0,0,0,.22);cursor:pointer}",
  "  .shiftcell .sname{display:block;font-size:9.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  "  .shiftcell .stime{display:block;font-size:9px;font-weight:700;opacity:.95;white-space:nowrap;overflow:hidden}",
  "  .shiftcell:disabled{cursor:default;opacity:1}",
  "  .emptycell{display:flex;align-items:center;justify-content:center;width:100%;min-height:35px;border-radius:8px}",
  "  button.emptycell{border:1.5px dashed var(--border2);background:transparent;color:var(--muted);font-family:inherit;font-size:16px;font-weight:700;cursor:pointer}",
  "  span.emptycell{color:var(--empty);font-size:13px}",
  "  .hint{margin-top:12px;font-size:13.5px}",
  "  .rowitem{display:flex;align-items:center;gap:10px;padding:12px 0;border-bottom:1px solid var(--row);flex-wrap:wrap}",
  "  .rowitem:last-child{border-bottom:none}",
  "  .grow{flex:1;min-width:140px}",
  "  .pill{font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;background:#134e4a;color:#5eead4}",
  "  .pill.crew{background:#1e3a5f;color:#93c5fd}",
  "  .pill.wait{background:#713f12;color:#fde68a}",
  "  .pill.ok{background:#14532d;color:#86efac}",
  "  .pill.no{background:#450a0a;color:#fca5a5}",
  "  .swapline{line-height:1.5}",
  "  nav{position:fixed;left:0;right:0;bottom:0;background:var(--nav-bg);border-top:1px solid var(--border);display:flex;z-index:10;padding-bottom:env(safe-area-inset-bottom)}",
  "  nav button{flex:1;background:none;border:none;color:var(--nav-text);padding:9px 0 12px;font-size:12.5px;cursor:pointer;position:relative}",
  "  nav button .ico{display:block;font-size:21px;margin-bottom:2px;line-height:1.15}",
  "  nav button.active{color:var(--accent);font-weight:800}",
  "  .navbadge{position:absolute;top:4px;left:calc(50% + 6px);min-width:20px;height:20px;padding:0 5px;border-radius:999px;background:#dc2626;color:#fff;font-size:12px;font-weight:800;line-height:20px;text-align:center;box-shadow:0 2px 6px rgba(0,0,0,.35)}",
  "  .modal{position:fixed;inset:0;background:rgba(0,0,0,.65);display:none;align-items:flex-end;z-index:20}",
  "  .modal.open{display:flex}",
  "  .sheet{background:var(--sheet);color:var(--text);width:100%;max-width:760px;margin:0 auto;border-radius:20px 20px 0 0;padding:18px 16px 28px;max-height:88vh;overflow-y:auto}",
  "  .sheet h3{margin:0 0 12px}",
  "  .shiftpick{display:block;width:100%;text-align:left;padding:14px;border:none;border-radius:14px;color:#fff;font-size:16px;font-weight:700;margin-bottom:10px;cursor:pointer;text-shadow:0 1px 2px rgba(0,0,0,.35)}",
  "  .grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}",
  "  input[type=color]{height:50px;padding:4px}",
  "  .hidden{display:none!important}",
  "  .codebox{font-size:26px;font-weight:800;letter-spacing:3px;text-align:center;background:var(--code-bg);border:1.5px dashed var(--accent);border-radius:14px;padding:14px;margin:10px 0;color:var(--code-text)}",
  "  .authchoice{margin-top:12px}",
  "  .themepick{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:8px}",
  "  .themeopt .swatch.photo{background-size:cover;background-position:center}",
  "  .themeopt{border:2px solid var(--border2);border-radius:14px;background:var(--input);color:var(--text);padding:10px 6px;cursor:pointer;font-size:14px;font-weight:700}",
  "  .themeopt .swatch{display:block;height:34px;border-radius:9px;margin-bottom:7px;border:1px solid rgba(0,0,0,.18)}",
  "  .themeopt.selected{border-color:var(--accent);outline:2px solid var(--accent);outline-offset:1px}",
  "  .bellwrap{position:relative;float:right}",
  "  .bell{background:rgba(255,255,255,.16);color:#fff;border:none;width:44px;height:44px;border-radius:50%;font-size:21px;cursor:pointer}",
  "  .bell .navbadge{top:-4px;left:auto;right:-4px}",
  "  #toasts{position:fixed;left:10px;right:10px;top:10px;z-index:40;display:flex;flex-direction:column;gap:8px;pointer-events:none}",
  "  .toast{background:var(--sheet);color:var(--text);border:1.5px solid var(--accent);border-radius:14px;padding:12px 14px;box-shadow:var(--shadow);pointer-events:auto;cursor:pointer;animation:toastin .25s ease-out}",
  "  .toast b{display:block;font-size:15px}",
  "  .toast span{font-size:13.5px;color:var(--muted)}",
  "  @keyframes toastin{from{transform:translateY(-14px);opacity:0}to{transform:none;opacity:1}}",
  "  .reminder{background:linear-gradient(135deg,#92400e,#b45309);color:#fff7ed;border:none}",
  "  .reminder h2{color:#fff}",
  "  .notifitem{padding:11px 0;border-bottom:1px solid var(--row)}",
  "  .notifitem:last-child{border-bottom:none}",
  "  .notifitem.unread b::after{content:\" • baru\";color:var(--accent);font-size:12px}",
  "  textarea{width:100%;padding:13px;border-radius:12px;border:1px solid var(--border2);background:var(--input);color:var(--text);font-size:16px;font-family:inherit}",
  "  .switchrow{display:flex;align-items:center;gap:10px;margin-top:14px}",
  "  .switchrow input{width:auto;transform:scale(1.5)}",
  "</style>",
  "</head>",
  "<body>",
  "<div id=\"toasts\"></div>",
  "<header>",
  "  <span class=\"bellwrap hidden\" id=\"bellWrap\"><button class=\"bell\" id=\"bellBtn\" aria-label=\"Notifikasi\">🔔<span class=\"navbadge hidden\" id=\"notifBadge\"></span></button></span>",
  "  <h1>Jadwal Shift</h1>",
  "  <div class=\"sub\" id=\"headerSub\">Shift Karyawan Toko</div>",
  "  <div id=\"weekNav\" class=\"weeknav hidden\" style=\"margin-top:14px\">",
  "    <button id=\"prevWeek\" aria-label=\"Minggu sebelumnya\">‹</button>",
  "    <div><div class=\"range\" id=\"weekRange\"></div>",
  "    <button id=\"thisWeek\" class=\"thisweek\">Minggu ini</button></div>",
  "    <button id=\"nextWeek\" aria-label=\"Minggu berikutnya\">›</button>",
  "  </div>",
  "</header>",
  "<main id=\"app\"></main>",
  "<nav id=\"bottomNav\" class=\"hidden\">",
  "  <button data-tab=\"jadwal\"><span class=\"ico\">🗓️</span>Jadwal</button>",
  "  <button data-tab=\"karyawan\"><span class=\"ico\">👥</span>Karyawan</button>",
  "  <button data-tab=\"tukar\"><span class=\"ico\">⇄</span>Tukar<span class=\"navbadge hidden\" id=\"swapBadge\"></span></button>",
  "  <button data-tab=\"shift\"><span class=\"ico\">🕐</span>Shift</button>",
  "  <button data-tab=\"profil\"><span class=\"ico\">👤</span>Profil</button>",
  "</nav>",
  "<div class=\"modal\" id=\"modal\"><div class=\"sheet\" id=\"sheet\"></div></div>",
  "",
  "<script>",
  "const $ = (s, el=document) => el.querySelector(s);",
  "const app = $('#app');",
  "let me = null, tab = 'jadwal', weekOffset = 0, board = null, userList = [], swapData = null, publicStats = null;",
  "const isManager = u => !!u && (u.role==='owner' || u.role==='leader');",
  "const roleLabel = r => r==='owner' ? 'Pemilik Toko' : r==='leader' ? 'Leader' : 'Crew';",
  "const THEMES = [",
  "  ['gelap','Gelap','linear-gradient(135deg,#0f766e 45%,#16241e 45%)'],",
  "  ['terang','Terang','linear-gradient(135deg,#ea580c 45%,#fff6ea 45%)'],",
  "  ['biru','Biru Malam','linear-gradient(135deg,#0284c7 45%,#14224a 45%)'],",
  "  ['ungu','Ungu Senja','linear-gradient(135deg,#db2777 45%,#2b1a44 45%)'],",
  "  ['hijau','Hijau Segar','linear-gradient(135deg,#059669 45%,#e9f9ef 45%)'],",
  "];",
  "function applyTheme(t, info){",
  "  let valid = (THEMES.some(x=>x[0]===t) || t==='foto') ? t : 'gelap';",
  "  const src = info || me || {};",
  "  if (valid==='foto' && !src.hasPhotoTheme) valid = 'gelap';",
  "  document.documentElement.dataset.theme = valid;",
  "  if (valid==='foto')",
  "    document.documentElement.style.setProperty('--photo-url', `url(\"/api/me/theme-photo?v=${src.photoThemeAt||0}\")`);",
  "  else document.documentElement.style.removeProperty('--photo-url');",
  "  if (me) me.theme = valid;",
  "  return valid;",
  "}",
  "function setSwapBadge(n){",
  "  const el = $('#swapBadge'); if (!el) return;",
  "  n = Number(n) || 0;",
  "  el.textContent = n > 99 ? '99+' : String(n);",
  "  el.classList.toggle('hidden', n <= 0);",
  "}",
  "async function refreshBadge(){",
  "  try { const s = await api('/api/state'); if (s.me) { setSwapBadge(s.me.swapBadge); setNotifBadge(s.me.notifBadge); applyTheme(s.me.theme, s.me); } }",
  "  catch {}",
  "}",
  "",
  "// ---------- notifikasi berbunyi ----------",
  "let notifTimer = null, lastNotifId = 0, audioCtx = null;",
  "function setNotifBadge(n){",
  "  const el = $('#notifBadge'); if (!el) return;",
  "  n = Number(n) || 0;",
  "  el.textContent = n > 99 ? '99+' : String(n);",
  "  el.classList.toggle('hidden', n <= 0);",
  "}",
  "document.addEventListener('click', ()=>{",
  "  try {",
  "    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();",
  "    if (audioCtx.state === 'suspended') audioCtx.resume();",
  "  } catch {}",
  "}, { passive:true });",
  "// Bunyi beda per jenis, dibuat programatis (tanpa file suara).",
  "function playNotifSound(kind){",
  "  if (!me || me.notifSound === false) return;",
  "  const patterns = {",
  "    swap_request:[880,1174], swap_leader:[784,988,1174],",
  "    swap_result:[659,880,1046], reminder:[523,523,659],",
  "    schedule_request:[740,988], recovery:[988,988,1318],",
  "  };",
  "  const notes = patterns[kind] || [880,1174];",
  "  try {",
  "    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();",
  "    if (audioCtx.state === 'suspended') audioCtx.resume();",
  "    notes.forEach((freq,i)=>{",
  "      const o = audioCtx.createOscillator(), g = audioCtx.createGain();",
  "      o.type = 'sine'; o.frequency.value = freq;",
  "      const t = audioCtx.currentTime + i*0.16;",
  "      g.gain.setValueAtTime(0.0001, t);",
  "      g.gain.exponentialRampToValueAtTime(0.22, t+0.02);",
  "      g.gain.exponentialRampToValueAtTime(0.0001, t+0.28);",
  "      o.connect(g).connect(audioCtx.destination);",
  "      o.start(t); o.stop(t+0.3);",
  "    });",
  "  } catch {}",
  "  try { if (navigator.vibrate) navigator.vibrate(kind==='reminder' ? [120,80,120] : [200,100,200]); } catch {}",
  "}",
  "function showToast(n){",
  "  const box = $('#toasts'); if (!box) return;",
  "  const el = document.createElement('div');",
  "  el.className = 'toast';",
  "  el.innerHTML = `<b>${esc(n.title)}</b><span>${esc(n.body||'')}</span>`;",
  "  el.onclick = ()=>{ el.remove(); if (n.tab) { tab = n.tab; enterApp(); } };",
  "  box.appendChild(el);",
  "  setTimeout(()=>el.remove(), 8000);",
  "}",
  "async function pollNotifications(first){",
  "  if (!me) return;",
  "  try {",
  "    const data = await api('/api/notifications');",
  "    setNotifBadge(data.unread);",
  "    const fresh = data.notifications.filter(n=>n.id > lastNotifId && !n.read);",
  "    if (data.notifications.length)",
  "      lastNotifId = Math.max(lastNotifId, ...data.notifications.map(n=>n.id));",
  "    if (!first) fresh.reverse().forEach(n=>{ showToast(n); playNotifSound(n.kind); });",
  "    if (fresh.length && !first) refreshBadge();",
  "  } catch {}",
  "}",
  "function startNotifPolling(){",
  "  stopNotifPolling();",
  "  pollNotifications(true);",
  "  notifTimer = setInterval(()=>pollNotifications(false), 15000);",
  "}",
  "function stopNotifPolling(){ if (notifTimer) { clearInterval(notifTimer); notifTimer = null; } }",
  "async function openNotifications(){",
  "  openSheet('<h3>Notifikasi</h3><p class=\"muted\">Memuat…</p>');",
  "  try {",
  "    const data = await api('/api/notifications');",
  "    const html = data.notifications.length",
  "      ? data.notifications.map(n=>`<div class=\"notifitem ${n.read?'':'unread'}\"><b>${esc(n.title)}</b><br><span class=\"muted\">${esc(n.body||'')}</span></div>`).join('')",
  "      : '<p class=\"muted\">Belum ada notifikasi.</p>';",
  "    openSheet(`<h3>Notifikasi</h3>${html}",
  "      <button class=\"btn secondary\" id=\"notifReadAll\">Tandai semua dibaca</button>",
  "      <button class=\"btn secondary\" onclick=\"closeSheet()\">Tutup</button>`);",
  "    $('#notifReadAll').onclick = async ()=>{",
  "      await api('/api/notifications/read', {}); setNotifBadge(0); closeSheet();",
  "    };",
  "  } catch(e){ openSheet(`<h3>Notifikasi</h3><p class=\"muted\">${esc(e.message)}</p>`); }",
  "}",
  "async function enablePushNotifications(){",
  "  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window))",
  "    throw new Error('HP/browser ini belum mendukung notifikasi push. Notifikasi di dalam aplikasi tetap jalan.');",
  "  const perm = await Notification.requestPermission();",
  "  if (perm !== 'granted') throw new Error('Izin notifikasi belum diberikan. Cek pengaturan notifikasi HP untuk aplikasi ini ya.');",
  "  const reg = await navigator.serviceWorker.ready;",
  "  const { publicKey } = await api('/api/push/public-key');",
  "  const raw = atob(publicKey.replace(/-/g,'+').replace(/_/g,'/'));",
  "  const key = Uint8Array.from(raw, c=>c.charCodeAt(0));",
  "  let sub = await reg.pushManager.getSubscription();",
  "  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly:true, applicationServerKey:key });",
  "  await api('/api/push/subscribe', { subscription: sub.toJSON() });",
  "  return true;",
  "}",
  "",
  "async function api(path, body) {",
  "  const r = await fetch(path, body === undefined ? {} : {",
  "    method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)",
  "  });",
  "  const data = await r.json().catch(()=>({}));",
  "  if (!r.ok) throw new Error(data.error || 'Terjadi kesalahan.');",
  "  return data;",
  "}",
  "const esc = s => String(s??'').replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
  "function passField(id, label, placeholder) {",
  "  return `<label>${label}</label><div class=\"passwrap\">",
  "    <input id=\"${id}\" type=\"password\" autocomplete=\"current-password\" placeholder=\"${placeholder||''}\">",
  "    <button type=\"button\" aria-label=\"Lihat sandi\" onclick=\"togglePass('${id}',this)\">👁️</button></div>`;",
  "}",
  "function togglePass(id, btn) {",
  "  const i = document.getElementById(id);",
  "  i.type = i.type === 'password' ? 'text' : 'password';",
  "  btn.textContent = i.type === 'password' ? '👁️' : '🙈';",
  "}",
  "function showError(e){ const el=$('#err'); if(el) el.textContent = e.message || e; }",
  "",
  "// ---------- tanggal ----------",
  "const DAY = 86400000;",
  "function mondayOf(offset){",
  "  const d = new Date(); d.setHours(0,0,0,0);",
  "  const dow = (d.getDay()+6)%7; // Senin=0",
  "  return new Date(d.getTime() - dow*DAY + offset*7*DAY);",
  "}",
  "const fmtDate = d => d.toISOString().slice(0,10); // aman: d tengah malam lokal -> hati-hati zona, pakai manual di bawah",
  "function dateStr(d){",
  "  const p=n=>String(n).padStart(2,'0');",
  "  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;",
  "}",
  "const MONTHS=['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];",
  "const DAYS=['Senin','Selasa','Rabu','Kamis','Jumat','Sabtu','Minggu'];",
  "const DAYS_SHORT=['Sen','Sel','Rab','Kam','Jum','Sab','Min'];",
  "",
  "// ---------- layar masuk / daftar / setup ----------",
  "async function boot(){",
  "  const s = await api('/api/state');",
  "  me = s.me; publicStats = s.stats || null;",
  "  applyTheme(me ? me.theme : 'gelap');",
  "  setSwapBadge(me ? me.swapBadge : 0);",
  "  setNotifBadge(me ? me.notifBadge : 0);",
  "  if (me) return enterApp();",
  "  viewHome();",
  "}",
  "function viewHome(){",
  "  shellAuth(`<div class=\"card\">",
  "    <h2>Selamat datang</h2>",
  "    <p class=\"muted\">Pengatur jadwal shift untuk toko apa pun. Tiap toko punya pemilik/leader, crew, dan jadwal sendiri-sendiri.</p>",
  "    ${publicStats ? `<p class=\"muted\"><b>Sudah dipakai ${publicStats.stores} toko • ${publicStats.people} orang</b></p>` : ''}",
  "    <button class=\"btn authchoice\" id=\"toLogin\">Masuk</button>",
  "    <button class=\"btn secondary authchoice\" id=\"toCreate\">Buat toko baru</button>",
  "    <button class=\"btn secondary authchoice\" id=\"toRegister\">Daftar jadi crew</button>",
  "    <p class=\"muted\" style=\"margin-top:12px\">Crew daftar pakai kode undangan dari leader tokonya.</p>",
  "  </div>`);",
  "  $('#toLogin').onclick = viewLogin;",
  "  $('#toCreate').onclick = viewCreateStore;",
  "  $('#toRegister').onclick = viewRegister;",
  "}",
  "function shellAuth(html){",
  "  stopNotifPolling(); lastNotifId = 0;",
  "  applyTheme('gelap'); setSwapBadge(0); setNotifBadge(0);",
  "  $('#bellWrap').classList.add('hidden');",
  "  $('#bottomNav').classList.add('hidden');",
  "  $('#weekNav').classList.add('hidden');",
  "  $('#headerSub').textContent = 'Shift karyawan, semua toko bisa pakai';",
  "  app.innerHTML = html;",
  "}",
  "function viewCreateStore(){",
  "  shellAuth(`<div class=\"card\">",
  "    <h2>Buat toko baru</h2>",
  "    <p class=\"muted\">Setelah toko dibuat, kamu dapat kode undangan untuk crew-mu daftar.</p>",
  "    <label>Nama toko</label><input id=\"storeName\" placeholder=\"Contoh: Toko Berkah\">",
  "    <label>Nama kamu</label><input id=\"name\" autocomplete=\"username\" placeholder=\"Nama kamu\">",
  "    <label>Peran kamu di toko ini</label><select id=\"creatorRole\">",
  "      <option value=\"leader\" selected>Saya leader</option>",
  "      <option value=\"owner\">Saya pemilik toko</option></select>",
  "    <p class=\"muted\" style=\"margin-top:8px\">Pemilik toko di atas leader: bisa melihat semua dan mengelola orang. Leader yang memimpin crew dan mengatur jadwal harian.</p>",
  "    ${passField('pass','Sandi (minimal 4 karakter, tanpa batas)')}",
  "    ${passField('pass2','Ulangi sandi')}",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" id=\"go\">Buat Toko &amp; Masuk</button>",
  "    <button class=\"link\" id=\"back\">← Kembali</button>",
  "    <p class=\"muted\" style=\"margin-top:12px\">Shift bawaan Pagi, Middle, Siang, dan Libur langsung dibuat untuk tokomu. Jaga sandimu baik-baik.</p>",
  "  </div>`);",
  "  $('#back').onclick = viewHome;",
  "  $('#go').onclick = async () => {",
  "    try {",
  "      if ($('#pass').value !== $('#pass2').value) throw new Error('Sandi ulangan tidak sama.');",
  "      const r = await api('/api/stores/create', {storeName:$('#storeName').value, name:$('#name').value, password:$('#pass').value, creatorRole:$('#creatorRole').value});",
  "      shellAuth(`<div class=\"card\">",
  "        <h2>Toko ${esc(r.storeName)} jadi! 🎉</h2>",
  "        <p class=\"muted\">Ini kode undangan tokomu. Kasih kode ini ke crew supaya mereka bisa daftar jadi crew di tokomu:</p>",
  "        <div class=\"codebox\">${esc(r.inviteCode)}</div>",
  "        <button class=\"btn secondary\" id=\"copyCode\">Salin kode</button>",
  "        <button class=\"btn\" id=\"enter\">Masuk ke Jadwal</button>",
  "        <p class=\"muted\" style=\"margin-top:12px\">Kode ini juga bisa dilihat lagi di menu Karyawan. Kalau bocor ke orang asing, kode bisa diganti di sana.</p>",
  "      </div>`);",
  "      $('#copyCode').onclick = () => copyText(r.inviteCode);",
  "      $('#enter').onclick = boot;",
  "    } catch(e){ showError(e); }",
  "  };",
  "}",
  "async function copyText(t){",
  "  try { await navigator.clipboard.writeText(t); alert('Kode tersalin: ' + t); }",
  "  catch { prompt('Salin kode ini:', t); }",
  "}",
  "function viewLogin(){",
  "  shellAuth(`<div class=\"card\">",
  "    <h2>Masuk</h2>",
  "    <label>Kode toko</label><input id=\"storeCode\" placeholder=\"Contoh: ABCD-2345\" style=\"text-transform:uppercase\">",
  "    <label>Nama</label><input id=\"name\" autocomplete=\"username\" placeholder=\"Nama kamu\">",
  "    ${passField('pass','Sandi')}",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" id=\"go\">Masuk</button>",
  "    <button class=\"link\" id=\"toRecovery\">Lupa sandi leader?</button><br>",
  "    <button class=\"link\" id=\"toRegister\">Belum punya akun? Daftar jadi crew</button><br>",
  "    <button class=\"link\" id=\"back\">← Kembali</button>",
  "  </div>`);",
  "  $('#back').onclick = viewHome;",
  "  $('#go').onclick = async () => {",
  "    try { await api('/api/login', {storeCode:$('#storeCode').value, name:$('#name').value, password:$('#pass').value}); boot(); }",
  "    catch(e){ showError(e); }",
  "  };",
  "  $('#toRegister').onclick = viewRegister;",
  "  $('#toRecovery').onclick = viewRecovery;",
  "}",
  "function viewRecovery(){",
  "  shellAuth(`<div class=\"card\">",
  "    <h2>Lupa sandi leader?</h2>",
  "    <p class=\"muted\">Tanpa email/WA. Minta kode pemulihan di bawah, kodenya muncul di akun <b>pengelola lain</b> (pemilik toko/leader lain) toko yang sama. Minta kode itu langsung ke dia, lalu masukkan di sini untuk membuat sandi baru. Kode berlaku 30 menit dan cuma bisa dipakai sekali.</p>",
  "    <p class=\"muted\">Kalau tokomu baru punya satu pengelola, tidak ada yang bisa memberi kode. Tambah co-leader selagi masih bisa masuk ya, biar aman.</p>",
  "    <label>Kode toko</label><input id=\"recStoreCode\" placeholder=\"Contoh: ABCD-2345\" style=\"text-transform:uppercase\">",
  "    <label>Nama leader/pemilik toko</label><input id=\"recName\" autocomplete=\"username\" placeholder=\"Nama yang lupa sandi\">",
  "    <div class=\"error\" id=\"err\"></div><div class=\"okmsg\" id=\"ok\"></div>",
  "    <button class=\"btn secondary\" id=\"recRequest\">Minta Kode Pemulihan</button>",
  "    <label>Kode pemulihan dari pengelola lain</label><input id=\"recCode\" placeholder=\"Contoh: K7M2QX\" style=\"text-transform:uppercase\">",
  "    ${passField('recNewPass','Sandi baru (minimal 4 karakter, tanpa batas)')}",
  "    ${passField('recNewPass2','Ulangi sandi baru')}",
  "    <button class=\"btn\" id=\"recReset\">Ganti Sandi</button>",
  "    <button class=\"link\" id=\"back\">← Kembali</button>",
  "  </div>`);",
  "  $('#back').onclick = viewHome;",
  "  $('#recRequest').onclick = async ()=>{",
  "    try {",
  "      const r = await api('/api/recovery/request', {storeCode:$('#recStoreCode').value, name:$('#recName').value});",
  "      $('#ok').textContent = r.message; $('#err').textContent='';",
  "    } catch(e){ showError(e); }",
  "  };",
  "  $('#recReset').onclick = async ()=>{",
  "    try {",
  "      if ($('#recNewPass').value !== $('#recNewPass2').value) throw new Error('Sandi ulangan tidak sama.');",
  "      const r = await api('/api/recovery/reset', {storeCode:$('#recStoreCode').value, name:$('#recName').value,",
  "        code:$('#recCode').value, newPassword:$('#recNewPass').value});",
  "      $('#ok').textContent = r.message; $('#err').textContent='';",
  "    } catch(e){ showError(e); }",
  "  };",
  "}",
  "",
  "function viewRegister(){",
  "  shellAuth(`<div class=\"card\">",
  "    <h2>Daftar jadi crew</h2>",
  "    <p class=\"muted\">Masukkan kode undangan dari leader tokomu, lalu buat akun dengan nama dan sandi buatanmu sendiri. Setelah daftar, tunggu persetujuan leader tokomu.</p>",
  "    <label>Kode toko</label><input id=\"storeCode\" placeholder=\"Contoh: ABCD-2345\" style=\"text-transform:uppercase\">",
  "    <label>Nama</label><input id=\"name\" autocomplete=\"username\" placeholder=\"Nama kamu\">",
  "    ${passField('pass','Buat sandi (minimal 4 karakter, tanpa batas)')}",
  "    ${passField('pass2','Ulangi sandi')}",
  "    <div class=\"error\" id=\"err\"></div><div class=\"okmsg\" id=\"ok\"></div>",
  "    <button class=\"btn\" id=\"go\">Daftar</button>",
  "    <button class=\"link\" id=\"toLogin\">Sudah punya akun? Masuk</button><br>",
  "    <button class=\"link\" id=\"back\">← Kembali</button>",
  "  </div>`);",
  "  $('#back').onclick = viewHome;",
  "  $('#go').onclick = async () => {",
  "    try {",
  "      if ($('#pass').value !== $('#pass2').value) throw new Error('Sandi ulangan tidak sama.');",
  "      const r = await api('/api/register', {storeCode:$('#storeCode').value, name:$('#name').value, password:$('#pass').value});",
  "      $('#ok').textContent = r.message; $('#err').textContent='';",
  "    } catch(e){ showError(e); }",
  "  };",
  "  $('#toLogin').onclick = viewLogin;",
  "}",
  "",
  "// ---------- aplikasi ----------",
  "function enterApp(){",
  "  $('#headerSub').textContent = `${me.store ? me.store.name + ' • ' : ''}` + (me.displayName||me.name) + ` • ${roleLabel(me.role)}`;",
  "  $('#bottomNav').classList.remove('hidden');",
  "  document.querySelectorAll('#bottomNav button').forEach(b=>{",
  "    b.classList.toggle('active', b.dataset.tab===tab);",
  "    b.onclick=()=>{ tab=b.dataset.tab; enterApp(); };",
  "  });",
  "  $('#weekNav').classList.toggle('hidden', tab!=='jadwal');",
  "  $('#bellWrap').classList.remove('hidden');",
  "  $('#bellBtn').onclick = openNotifications;",
  "  applyTheme(me.theme); setSwapBadge(me.swapBadge); setNotifBadge(me.notifBadge);",
  "  if (!notifTimer) startNotifPolling();",
  "  refreshBadge();",
  "  if (tab==='jadwal') viewBoard();",
  "  else if (tab==='karyawan') viewUsers();",
  "  else if (tab==='tukar') viewSwap();",
  "  else if (tab==='shift') viewShifts();",
  "  else viewProfile();",
  "}",
  "$('#prevWeek').onclick=()=>{weekOffset--;viewBoard();};",
  "$('#nextWeek').onclick=()=>{weekOffset++;viewBoard();};",
  "$('#thisWeek').onclick=()=>{weekOffset=0;viewBoard();};",
  "",
  "async function viewBoard(){",
  "  const mon = mondayOf(weekOffset);",
  "  const days = [...Array(7)].map((_,i)=>new Date(mon.getTime()+i*DAY));",
  "  const from = dateStr(days[0]), to = dateStr(days[6]);",
  "  $('#weekRange').textContent =",
  "    `${days[0].getDate()} ${MONTHS[days[0].getMonth()].slice(0,3)} – ${days[6].getDate()} ${MONTHS[days[6].getMonth()]} ${days[6].getFullYear()}`;",
  "  board = await api(`/api/board?from=${from}&to=${to}`);",
  "  me = board.me;",
  "  applyTheme(me.theme); setSwapBadge(me.swapBadge);",
  "  const shiftById = Object.fromEntries(board.shifts.map(s=>[s.id,s]));",
  "  const assign = {};",
  "  board.assignments.forEach(a=>assign[a.user_id+'|'+a.date]=a.shift_id);",
  "  const todayStr = dateStr(new Date());",
  "  const myToday = shiftById[assign[me.id+'|'+todayStr]];",
  "  const leader = isManager(me);",
  "  const nowD = new Date();",
  "",
  "  let html = '';",
  "  if (leader && board.reminder) html += `<div class=\"card reminder\"><h2>🔔 Pengingat bikin jadwal</h2>",
  "    <p style=\"margin:4px 0 0\">${esc(board.reminder.message)}</p></div>`;",
  "  html += `<div class=\"card todaycard\"><div class=\"grow\">",
  "      <div class=\"muted\">Hari ini, ${DAYS[(nowD.getDay()+6)%7]} ${nowD.getDate()} ${MONTHS[nowD.getMonth()]} ${nowD.getFullYear()}</div>",
  "      <h2 style=\"margin-top:4px\">${myToday ? 'Jadwalmu hari ini' : 'Jadwalmu hari ini belum diatur'}</h2>",
  "    </div>${myToday ? `<span class=\"todaybadge\" style=\"background:${esc(myToday.color)}\">${esc(myToday.name)}${myToday.start_time?' '+myToday.start_time.replace(':','.') : ''}</span>` : ''}</div>`;",
  "  html += `<div class=\"legend\"><span class=\"legendtitle\">Jenis shift</span>${board.shifts.map(s=>",
  "    `<span class=\"badge\" style=\"background:${esc(s.color)}\">${esc(s.name)}${s.start_time?' '+s.start_time.replace(':','.') : ''}</span>`).join('')}</div>`;",
  "  const avatarColors = ['#ea580c','#2563eb','#9333ea','#059669','#db2777','#d97706','#0891b2'];",
  "  html += `<div class=\"schedwrap\"><table class=\"sched\"><colgroup><col style=\"width:26%\">${'<col>'.repeat(7)}</colgroup><thead><tr><th class=\"who\">Karyawan</th>`;",
  "  days.forEach((d,i)=>{",
  "    const ds=dateStr(d), hol=board.holidays.includes(ds), isToday=ds===todayStr;",
  "    const headInner = `<span class=\"dayname\">${DAYS_SHORT[i]}</span><span class=\"daynum\">${d.getDate()}</span>`",
  "      + (isToday?'<span class=\"daypill\">Hari ini</span>':'')",
  "      + (hol?'<span class=\"daypill hol\">Libur</span>':'');",
  "    html += `<th class=\"${isToday?'today':''} ${hol?'holiday':''}\">` + (leader",
  "      ? `<button type=\"button\" class=\"dayhead\" onclick=\"toggleHoliday('${ds}',${hol})\" title=\"Ketuk tanggal untuk libur toko\">${headInner}</button>`",
  "      : `<span class=\"dayhead\">${headInner}</span>`) + `</th>`;",
  "  });",
  "  html += `</tr></thead><tbody>`;",
  "  board.users.forEach(u=>{",
  "    const full = u.displayName||u.name;",
  "    html += `<tr class=\"${u.id===me.id?'ownrow':''}\"><td><div class=\"whocell\">`",
  "      + `<span class=\"avatar\" style=\"background:${avatarColors[Math.abs(u.id)%avatarColors.length]}\">${esc(full[0].toUpperCase())}</span>`",
  "      + `<span class=\"whotext\"><span class=\"whoname\" title=\"${esc(full)}\">${esc(full)}</span>`",
  "      + `<span class=\"whorole\">${roleLabel(u.role)}${u.id===me.id?' (kamu)':''}</span></span></div></td>`;",
  "    days.forEach(d=>{",
  "      const ds=dateStr(d), isToday=ds===todayStr;",
  "      const sh = shiftById[assign[u.id+'|'+ds]];",
  "      html += `<td class=\"${isToday?'today':''}\">`;",
  "      if (sh) html += `<button type=\"button\" class=\"shiftcell\" style=\"background:${esc(sh.color)}\"`",
  "        + ` title=\"${esc(full)} — ${esc(sh.name)}${sh.start_time?' '+sh.start_time.replace(':','.') : ''}\"`",
  "        + (leader?` onclick=\"pickShift(${u.id},'${ds}')\"`:' disabled')",
  "        + `><span class=\"sname\">${esc(sh.name)}</span>`",
  "        + (sh.start_time?`<span class=\"stime\">${sh.start_time.replace(':','.')}</span>`:'')",
  "        + `</button>`;",
  "      else if (leader) html += `<button type=\"button\" class=\"emptycell\" onclick=\"pickShift(${u.id},'${ds}')\" aria-label=\"Atur shift ${esc(full)}\">+</button>`;",
  "      else html += `<span class=\"emptycell\">—</span>`;",
  "      html += `</td>`;",
  "    });",
  "    html += `</tr>`;",
  "  });",
  "  html += `</tbody></table></div>`;",
  "  html += leader",
  "    ? `<p class=\"muted hint\">Ketuk sel karyawan untuk mengatur shiftnya, sel <b>+</b> untuk yang belum terjadwal. Ketuk tanggal untuk menandai libur toko.</p>`",
  "    : `<p class=\"muted hint\">Kamu bisa melihat jadwal di sini. Yang mengatur jadwal adalah pemilik toko/leader.</p>`;",
  "  html += scheduleRequestsHtml(board.scheduleRequests || []);",
  "  app.innerHTML = html;",
  "}",
  "// ---------- request jadwal (catatan di bawah jadwal; formulir di panel + privasi) ----------",
  "function reqKindLabel(r){",
  "  if (r.kind==='libur') return 'Minta libur';",
  "  if (r.kind==='shift') return 'Minta shift ' + (r.shift ? r.shift.name : '');",
  "  return 'Catatan';",
  "}",
  "function reqStatusPill(status){",
  "  const map = { pending:['Menunggu leader','wait'], done:['Sudah diatur','ok'], rejected:['Ditolak','no'] };",
  "  const m = map[status] || [status,''];",
  "  return `<span class=\"pill ${m[1]}\">${m[0]}</span>`;",
  "}",
  "function scheduleRequestsHtml(requests){",
  "  let html = `<div class=\"card\"><h2>Request Jadwal</h2>",
  "    <p class=\"muted\">Catatan request di bawah jadwal. Yang publik bisa dibaca semua orang di toko ini; yang 🔒 hanya pemilik toko, leader & co-leader.</p>",
  "    <button class=\"btn small\" onclick=\"openRequestForm()\">+ Request Jadwal</button>`;",
  "  if (requests.length) html += requests.map(r=>`<div class=\"rowitem\"><div class=\"grow swapline\">",
  "      <b>${esc(r.user.displayName)}</b> • ${esc(reqKindLabel(r))}<br>",
  "      ${fmtLongDate(r.date)}${r.note?`<br><span class=\"muted\">“${esc(r.note)}”</span>`:''}<br>",
  "      ${reqStatusPill(r.status)}${r.visibility==='leader'?' <span class=\"pill wait\">🔒 Hanya leader</span>':''}</div>",
  "      ${r.canDecide?`<button class=\"btn small\" onclick=\"decideRequest(${r.id},'done')\">Sudah diatur</button>",
  "        <button class=\"btn small danger\" onclick=\"decideRequest(${r.id},'rejected')\">Tolak</button>`:''}",
  "      ${r.canDelete?`<button class=\"btn small secondary\" onclick=\"deleteRequest(${r.id})\">Hapus</button>`:''}",
  "    </div>`).join('');",
  "  else html += `<p class=\"muted\" style=\"margin-top:10px\">Belum ada request jadwal.</p>`;",
  "  html += `</div>`;",
  "  return html;",
  "}",
  "function openRequestForm(){",
  "  const tomorrow = dateStr(new Date(Date.now()+DAY));",
  "  openSheet(`<h3>Request Jadwal</h3>",
  "    <p class=\"muted\">Crew, leader, co-leader, dan pemilik toko bisa request jadwal untuk dirinya. Pemilik/leader yang menandai sudah diatur/ditolak.</p>",
  "    <label>Tanggal</label><input type=\"date\" id=\"reqDate\" value=\"${tomorrow}\">",
  "    <label>Jenis request</label><select id=\"reqKind\">",
  "      <option value=\"libur\">Minta libur</option>",
  "      <option value=\"shift\">Minta shift tertentu</option>",
  "      <option value=\"catatan\">Catatan</option></select>",
  "    <div id=\"reqShiftWrap\" class=\"hidden\"><label>Shift yang diminta</label><select id=\"reqShift\">",
  "      ${(board?board.shifts:[]).map(sh=>`<option value=\"${sh.id}\">${esc(sh.name)}${sh.start_time?' '+sh.start_time.replace(':','.') : ''}</option>`).join('')}</select></div>",
  "    <label>Keterangan (boleh kosong, maks 200 karakter)</label>",
  "    <textarea id=\"reqNote\" maxlength=\"200\" rows=\"2\" placeholder=\"Contoh: ada acara keluarga / bisa masuk Middle\"></textarea>",
  "    <label>Siapa yang bisa membaca?</label><select id=\"reqVisibility\">",
  "      <option value=\"public\">Semua orang bisa baca</option>",
  "      <option value=\"leader\">🔒 Hanya pemilik toko, leader & co-leader</option></select>",
  "    <div class=\"error\" id=\"reqErr\"></div>",
  "    <button class=\"btn\" id=\"reqSubmit\">Kirim Request Jadwal</button>",
  "    <button class=\"btn secondary\" onclick=\"closeSheet()\">Batal</button>`);",
  "  initScheduleRequestForm();",
  "}",
  "function initScheduleRequestForm(){",
  "  const kind = $('#reqKind'); if (!kind) return;",
  "  kind.onchange = ()=>$('#reqShiftWrap').classList.toggle('hidden', kind.value!=='shift');",
  "  $('#reqSubmit').onclick = async ()=>{",
  "    try {",
  "      await api('/api/schedule-requests/create', { date:$('#reqDate').value, kind:kind.value,",
  "        shiftId: kind.value==='shift' ? Number($('#reqShift').value) : null, note:$('#reqNote').value,",
  "        visibility: $('#reqVisibility').value });",
  "      closeSheet();",
  "      alert('Request jadwal terkirim. Leader dapat notifikasinya.');",
  "      viewBoard();",
  "    } catch(e){ $('#reqErr').textContent = e.message; }",
  "  };",
  "}",
  "async function decideRequest(id, decision){",
  "  if (!confirm(decision==='done' ? 'Tandai request ini sudah diatur?' : 'Tolak request ini?')) return;",
  "  try { await api('/api/schedule-requests/decide', {id, decision}); viewBoard(); }",
  "  catch(e){ alert(e.message); }",
  "}",
  "async function deleteRequest(id){",
  "  if (!confirm('Hapus request jadwalmu ini?')) return;",
  "  try { await api('/api/schedule-requests/delete', {id}); viewBoard(); }",
  "  catch(e){ alert(e.message); }",
  "}",
  "async function toggleHoliday(date, on){",
  "  if (!confirm(on ? 'Hapus tanda libur toko tanggal ini?' : 'Tandai tanggal ini sebagai libur toko?')) return;",
  "  await api('/api/holiday', {date, on:!on}); viewBoard();",
  "}",
  "function openSheet(html){ $('#sheet').innerHTML=html; $('#modal').classList.add('open'); }",
  "function closeSheet(){ $('#modal').classList.remove('open'); }",
  "$('#modal').addEventListener('click', e=>{ if(e.target.id==='modal') closeSheet(); });",
  "",
  "function pickShift(userId, date){",
  "  const u = board.users.find(x=>x.id===userId); const userName = u ? (u.displayName||u.name) : '';",
  "  const d = new Date(date+'T00:00:00');",
  "  openSheet(`<h3>${esc(userName)} — ${DAYS[(d.getDay()+6)%7]} ${d.getDate()} ${MONTHS[d.getMonth()]}</h3>",
  "    ${board.shifts.map(s=>`<button class=\"shiftpick\" style=\"background:${esc(s.color)}\"",
  "      onclick=\"setShift(${userId},'${date}',${s.id})\">${esc(s.name)}${s.start_time?' • '+s.start_time.replace(':','.')+(s.end_time?'–'+s.end_time.replace(':','.'):'') : ''}</button>`).join('')}",
  "    <button class=\"btn secondary\" onclick=\"setShift(${userId},'${date}',null)\">Kosongkan</button>",
  "    <button class=\"btn secondary\" onclick=\"closeSheet()\">Batal</button>`);",
  "}",
  "async function setShift(userId, date, shiftId){",
  "  await api('/api/assignment', {userId, date, shiftId});",
  "  closeSheet(); viewBoard();",
  "}",
  "",
  "",
  "// ---------- tukar shift (menu sendiri) ----------",
  "async function viewSwap(){",
  "  swapData = await api('/api/swaps');",
  "  setSwapBadge(swapData.swapBadge);",
  "  app.innerHTML = swapHtml();",
  "  initSwapForm();",
  "}",
  "function fmtLongDate(ds){",
  "  const d = new Date(ds+'T00:00:00');",
  "  return `${DAYS[(d.getDay()+6)%7]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;",
  "}",
  "function swapStatusPill(status){",
  "  const map = { waiting_target:['Menunggu teman','wait'], waiting_leader:['Menunggu leader','wait'],",
  "    approved:['Disetujui','ok'], rejected_target:['Ditolak teman','no'],",
  "    rejected_leader:['Ditolak leader','no'], cancelled:['Dibatalkan','no'] };",
  "  const m = map[status] || [status,''];",
  "  return `<span class=\"pill ${m[1]}\">${m[0]}</span>`;",
  "}",
  "function swapBadge(s){",
  "  return `<span class=\"badge\" style=\"background:${esc(s.color)}\">${esc(s.name)}${s.startTime?' '+s.startTime.replace(':','.') : ''}</span>`;",
  "}",
  "function swapRowHtml(sw){",
  "  let buttons = '';",
  "  if (sw.canTargetDecide) buttons += `<button class=\"btn small\" onclick=\"swapTargetDecision(${sw.id},'approve')\">Setuju</button>",
  "    <button class=\"btn small danger\" onclick=\"swapTargetDecision(${sw.id},'reject')\">Tolak</button>`;",
  "  if (sw.canLeaderDecide) buttons += `<button class=\"btn small\" onclick=\"swapLeaderDecision(${sw.id},'approve')\">Setujui (Leader)</button>",
  "    <button class=\"btn small danger\" onclick=\"swapLeaderDecision(${sw.id},'reject')\">Tolak (Leader)</button>`;",
  "  if (sw.canCancel) buttons += `<button class=\"btn small secondary\" onclick=\"swapCancel(${sw.id})\">Batalkan</button>`;",
  "  return `<div class=\"rowitem\"><div class=\"grow swapline\">",
  "    <b>${esc(sw.requester.displayName)}</b> ${swapBadge(sw.requesterShift)} ${fmtLongDate(sw.requesterDate)}<br>",
  "    ⇄ <b>${esc(sw.target.displayName)}</b> ${swapBadge(sw.targetShift)} ${fmtLongDate(sw.targetDate)}<br>",
  "    ${swapStatusPill(sw.status)}</div>${buttons}</div>`;",
  "}",
  "function swapHtml(){",
  "  if (!swapData) return '';",
  "  const mine = swapData.myAssignments, cols = swapData.colleagues.filter(c=>c.assignments.length);",
  "  let html = `<div class=\"card\"><h2>Tukar Shift</h2>",
  "    <p class=\"muted\">Ajukan tukar shift dengan teman: temanmu setuju dulu, lalu pemilik toko/leader memberi persetujuan akhir. Jadwal tertukar otomatis kalau leader menyetujui.</p>`;",
  "  if (mine.length && cols.length){",
  "    html += `<label>Shift kamu yang mau ditukar</label><select id=\"swapMyDate\">",
  "      ${mine.map(a=>`<option value=\"${a.date}\">${fmtLongDate(a.date)} — ${esc(a.shiftName)}${a.startTime?' '+a.startTime.replace(':','.') : ''}</option>`).join('')}</select>",
  "      <label>Tukar dengan</label><select id=\"swapTarget\">",
  "      ${cols.map(c=>`<option value=\"${c.id}\">${esc(c.displayName)}</option>`).join('')}</select>",
  "      <label>Shift teman yang kamu ambil</label><select id=\"swapTargetDate\"></select>",
  "      <div class=\"error\" id=\"swapErr\"></div>",
  "      <button class=\"btn\" id=\"swapSubmit\">Ajukan Tukar Shift</button>`;",
  "  } else {",
  "    html += `<p class=\"muted\" style=\"margin-top:10px\">Belum bisa mengajukan: kamu dan temanmu harus sama-sama sudah punya shift terjadwal dulu.</p>`;",
  "  }",
  "  const incoming = swapData.swaps.filter(sw=>sw.canTargetDecide);",
  "  if (incoming.length) html += `<h2 style=\"margin-top:18px\">Permintaan tukar untukmu (${incoming.length})</h2>` + incoming.map(swapRowHtml).join('');",
  "  const forLeader = swapData.swaps.filter(sw=>sw.canLeaderDecide);",
  "  if (forLeader.length) html += `<h2 style=\"margin-top:18px\">Menunggu persetujuan pemilik/leader (${forLeader.length})</h2>` + forLeader.map(swapRowHtml).join('');",
  "  const shown = new Set([...incoming, ...forLeader].map(sw=>sw.id));",
  "  const rest = swapData.swaps.filter(sw=>!shown.has(sw.id));",
  "  if (rest.length) html += `<h2 style=\"margin-top:18px\">Status tukar shift</h2>` + rest.map(swapRowHtml).join('');",
  "  if (!swapData.swaps.length) html += `<p class=\"muted\" style=\"margin-top:10px\">Belum ada permintaan tukar shift.</p>`;",
  "  html += `</div>`;",
  "  return html;",
  "}",
  "function fillSwapTargetDates(){",
  "  const sel = $('#swapTargetDate'); if (!sel || !swapData) return;",
  "  const c = swapData.colleagues.find(x=>x.id===Number($('#swapTarget').value));",
  "  sel.innerHTML = (c ? c.assignments : []).map(a=>",
  "    `<option value=\"${a.date}\">${fmtLongDate(a.date)} — ${esc(a.shiftName)}${a.startTime?' '+a.startTime.replace(':','.') : ''}</option>`).join('');",
  "}",
  "function initSwapForm(){",
  "  const t = $('#swapTarget'); if (!t) return;",
  "  t.onchange = fillSwapTargetDates; fillSwapTargetDates();",
  "  $('#swapSubmit').onclick = async ()=>{",
  "    try{",
  "      await api('/api/swaps/create', { targetUserId:Number(t.value),",
  "        myDate:$('#swapMyDate').value, targetDate:$('#swapTargetDate').value });",
  "      alert('Permintaan tukar terkirim. Menunggu temanmu setuju.'); viewSwap();",
  "    }catch(e){ $('#swapErr').textContent = e.message; }",
  "  };",
  "}",
  "async function swapTargetDecision(id, decision){",
  "  if (decision==='reject' && !confirm('Tolak permintaan tukar ini?')) return;",
  "  try{ await api('/api/swaps/target-decision', {swapId:id, decision}); viewSwap(); }",
  "  catch(e){ alert(e.message); }",
  "}",
  "async function swapLeaderDecision(id, decision){",
  "  if (!confirm(decision==='approve' ? 'Setujui tukar ini? Jadwal keduanya langsung tertukar.' : 'Tolak tukar ini?')) return;",
  "  try{ await api('/api/swaps/leader-decision', {swapId:id, decision}); viewSwap(); }",
  "  catch(e){ alert(e.message); viewSwap(); }",
  "}",
  "async function swapCancel(id){",
  "  if (!confirm('Batalkan permintaan tukar ini?')) return;",
  "  try{ await api('/api/swaps/cancel', {swapId:id}); viewSwap(); }",
  "  catch(e){ alert(e.message); }",
  "}",
  "",
  "// ---------- karyawan ----------",
  "async function viewUsers(){",
  "  if (!isManager(me)){",
  "    app.innerHTML = `<div class=\"card\"><h2>Karyawan</h2><p class=\"muted\">Menu ini khusus pemilik toko dan leader. Kamu bisa melihat jadwal di menu Jadwal.</p></div>`;",
  "    return;",
  "  }",
  "  const data = await api('/api/users');",
  "  const users = data.users; userList = users;",
  "  let recoveryHtml = '';",
  "  try {",
  "    const rec = await api('/api/recovery/pending');",
  "    if (rec.pending.length) recoveryHtml = `<div class=\"card\"><h2>🔑 Kode pemulihan sandi</h2>",
  "      <p class=\"muted\">Pengelola berikut lupa sandi. Berikan kodenya langsung ke dia ya, jangan dibagikan ke orang lain. Kode berlaku 30 menit, sekali pakai.</p>`",
  "      + rec.pending.map(r=>`<div class=\"rowitem\"><div class=\"grow\"><b>${esc(r.displayName)}</b></div>",
  "          <span class=\"codebox\" style=\"margin:0;padding:8px 14px;font-size:20px\">${esc(r.code||'')}</span></div>`).join('')",
  "      + `</div>`;",
  "  } catch {}",
  "  const pending = users.filter(u=>u.status==='pending');",
  "  const active = users.filter(u=>u.status==='active');",
  "  let html = recoveryHtml + `<div class=\"card\"><h2>Kode undangan toko</h2>",
  "    <p class=\"muted\">Kasih kode ini ke crew <b>${esc(data.store.name)}</b> supaya mereka bisa daftar sendiri. Permintaan masuknya muncul di sini untuk kamu setujui.</p>",
  "    <div class=\"codebox\" id=\"inviteCode\">${esc(data.store.inviteCode)}</div>",
  "    <button class=\"btn secondary\" onclick=\"copyText('${esc(data.store.inviteCode)}')\">Salin kode</button>",
  "    <button class=\"btn secondary\" onclick=\"regenCode()\">Ganti kode (kalau bocor)</button>",
  "    <p class=\"muted\" style=\"margin-top:10px\">Kalau kode diganti, kode lama langsung tidak bisa dipakai daftar. Crew yang sudah terdaftar tetap bisa masuk pakai kode baru.</p></div>`;",
  "  if (pending.length){",
  "    html += `<div class=\"card\"><h2>Permintaan masuk (${pending.length})</h2>",
  "      <p class=\"muted\">Mereka sudah daftar sendiri dan menunggu keputusanmu.</p>`;",
  "    pending.forEach(u=>{",
  "      html += `<div class=\"rowitem\"><span class=\"avatar\">${esc((u.displayName||u.name)[0].toUpperCase())}</span>",
  "        <div class=\"grow\"><b>${esc(u.displayName||u.name)}</b><br><span class=\"muted\">nama login: ${esc(u.name)}</span></div>",
  "        <button class=\"btn small secondary\" onclick=\"renameAlias(${u.id})\">Ganti Nama Tampilan</button>",
  "        <button class=\"btn small\" onclick=\"approve(${u.id},'crew')\">Terima Crew</button>",
  "        <button class=\"btn small\" onclick=\"approve(${u.id},'leader')\">Terima Leader</button>",
  "        ${(me.role==='owner'||me.isMain) ? `<button class=\"btn small\" onclick=\"approve(${u.id},'owner')\">Terima Pemilik Toko</button>` : ''}",
  "        <button class=\"btn small danger\" onclick=\"approve(${u.id},'reject')\">Tolak</button></div>`;",
  "    });",
  "    html += `</div>`;",
  "  }",
  "  html += `<div class=\"card\"><h2>Tambah karyawan manual</h2>",
  "    <label>Nama</label><input id=\"newName\" placeholder=\"Nama karyawan\">",
  "    ${passField('newPass','Sandi awal (minimal 4 karakter)')}",
  "    <label>Level</label><select id=\"newRole\">",
  "      <option value=\"crew\">Crew (lihat saja)</option><option value=\"leader\">Leader (bisa mengatur)</option>${(me.role==='owner'||me.isMain)?'<option value=\"owner\">Pemilik Toko</option>':''}</select>",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" id=\"addUser\">+ Tambah Karyawan</button></div>`;",
  "  html += `<div class=\"card\"><h2>Karyawan aktif</h2>`;",
  "  active.forEach(u=>{",
  "    html += `<div class=\"rowitem\"><span class=\"avatar\">${esc((u.displayName||u.name)[0].toUpperCase())}</span>",
  "      <div class=\"grow\"><b>${esc(u.displayName||u.name)}</b>${u.id===me.id?' <span class=\"muted\">(kamu)</span>':''}<br><span class=\"muted\">nama login: ${esc(u.name)}</span><br>",
  "      <span class=\"muted\">${u.role==='owner'?'Pemilik Toko':u.isMain?'Leader utama':roleLabel(u.role)}</span></div>",
  "      <span class=\"pill ${u.role==='crew'?'crew':''}\">${roleLabel(u.role)}</span>`;",
  "    if (u.id!==me.id) html += `<button class=\"btn small secondary\" onclick=\"renameAlias(${u.id})\">Ganti Nama Tampilan</button>`;",
  "    if (u.role==='owner' && u.id===me.id){",
  "      html += `<button class=\"btn small secondary\" onclick=\"setRole(${u.id},'leader')\">Turun Jadi Leader</button>`;",
  "    } else if (u.role!=='owner' && u.id!==me.id){",
  "      if (!u.isMain) html += `<button class=\"btn small secondary\" onclick=\"setRole(${u.id},'${u.role==='leader'?'crew':'leader'}')\">${u.role==='leader'?'Jadikan Crew':'Jadikan Leader'}</button>`;",
  "      if (me.role==='owner'||me.isMain) html += `<button class=\"btn small secondary\" onclick=\"setRole(${u.id},'owner')\">Angkat Pemilik Toko</button>`;",
  "      if (!u.isMain) html += `<button class=\"btn small secondary\" onclick=\"resetPass(${u.id})\">Reset Sandi</button>",
  "        <button class=\"btn small danger\" onclick=\"kick(${u.id})\">Kick</button>`;",
  "    } else if (u.id===me.id && me.isMain && me.role==='leader'){",
  "      html += `<button class=\"btn small secondary\" onclick=\"setRole(${u.id},'owner')\">Angkat Saya Pemilik Toko</button>`;",
  "    }",
  "    html += `</div>`;",
  "  });",
  "  html += `</div>`;",
  "  app.innerHTML = html;",
  "  $('#addUser').onclick = async ()=>{",
  "    try{",
  "      await api('/api/users/add', {name:$('#newName').value, password:$('#newPass').value, role:$('#newRole').value});",
  "      viewUsers();",
  "    }catch(e){ showError(e); }",
  "  };",
  "}",
  "async function approve(id, decision){",
  "  if (decision==='reject' && !confirm('Tolak pendaftaran orang ini?')) return;",
  "  await api('/api/users/approve', {userId:id, decision}); viewUsers();",
  "}",
  "async function regenCode(){",
  "  if (!confirm('Ganti kode undangan? Kode lama langsung tidak bisa dipakai daftar lagi.')) return;",
  "  const r = await api('/api/store/code/regenerate', {});",
  "  alert('Kode baru tokomu: ' + r.inviteCode);",
  "  viewUsers();",
  "}",
  "async function setRole(id, role){",
  "  const u=userList.find(x=>x.id===id); const name=u?(u.displayName||u.name):'';",
  "  if (role==='owner' && !confirm(`Angkat ${name} jadi Pemilik Toko? Pemilik toko di atas leader dan tidak bisa di-kick/diturunkan orang lain.`)) return;",
  "  if (u && u.role==='owner' && role==='leader' && !confirm('Turun jadi Leader? Kamu tidak lagi jadi Pemilik Toko.')) return;",
  "  try{ await api('/api/users/role', {userId:id, role}); if (id===me.id) { const s=await api('/api/state'); me=s.me; enterApp(); } else viewUsers(); }",
  "  catch(e){ alert(e.message); }",
  "}",
  "async function kick(id){",
  "  const u=userList.find(x=>x.id===id); const name=u?(u.displayName||u.name):'';",
  "  if (!confirm(`Kick ${name}? Dia tidak bisa masuk lagi dan hilang dari jadwal.`)) return;",
  "  await api('/api/users/kick', {userId:id}); viewUsers();",
  "}",
  "function resetPass(id){",
  "  const u=userList.find(x=>x.id===id); const name=u?(u.displayName||u.name):'';",
  "  openSheet(`<h3>Reset sandi ${esc(name)}</h3>",
  "    ${passField('rp','Sandi baru (minimal 4 karakter)')}",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" onclick=\"doResetPass(${id})\">Simpan Sandi Baru</button>",
  "    <button class=\"btn secondary\" onclick=\"closeSheet()\">Batal</button>`);",
  "}",
  "async function doResetPass(id){",
  "  try{ await api('/api/users/reset-password', {userId:id, password:$('#rp').value}); closeSheet(); alert('Sandi berhasil direset.'); }",
  "  catch(e){ showError(e); }",
  "}",
  "function renameAlias(id){",
  "  const u=userList.find(x=>x.id===id); if(!u) return;",
  "  openSheet(`<h3>Ganti nama tampilan</h3>",
  "    <p class=\"muted\">Nama ini hanya tampil di kamu sebagai pemilik/leader. ${esc(u.name)} tetap melihat nama pilihannya sendiri, crew lain juga melihat nama pilihannya.</p>",
  "    <label>Nama tampilan versi pemilik/leader</label><input id=\"aliasName\" maxlength=\"40\" value=\"${esc(u.leaderAlias||'')}\" placeholder=\"${esc(u.ownDisplayName||u.name)}\">",
  "    <p class=\"muted\" style=\"margin-top:8px\">Kosongkan lalu simpan untuk menghapus dan kembali ke nama pilihannya.</p>",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" onclick=\"doRenameAlias(${id})\">Simpan</button>",
  "    <button class=\"btn secondary\" onclick=\"closeSheet()\">Batal</button>`);",
  "}",
  "async function doRenameAlias(id){",
  "  try{ await api('/api/users/alias', {userId:id, alias:$('#aliasName').value}); closeSheet(); viewUsers(); }",
  "  catch(e){ showError(e); }",
  "}",
  "",
  "// ---------- shift custom ----------",
  "async function viewShifts(){",
  "  const {shifts} = await api('/api/shifts');",
  "  const leader = isManager(me);",
  "  let html = `<div class=\"card\"><h2>Jenis shift</h2>",
  "    <p class=\"muted\">${leader?'Buat shift custom sendiri, misalnya Middle, lengkap dengan jam dan warnanya.':'Jenis shift yang dipakai di jadwal.'}</p>`;",
  "  shifts.forEach(s=>{",
  "    html += `<div class=\"rowitem\"><span class=\"badge\" style=\"background:${esc(s.color)}\">${esc(s.name)}${s.start_time?' '+s.start_time.replace(':','.') : ''}</span>",
  "      <div class=\"grow muted\">${s.start_time?('Masuk '+s.start_time.replace(':','.')):'Tanpa jam'}${s.end_time?' • Pulang '+s.end_time.replace(':','.'):''}</div>`;",
  "    if (leader) html += `<button class=\"btn small secondary\" onclick='editShift(${JSON.stringify(s)})'>Edit</button>",
  "      <button class=\"btn small danger\" onclick=\"deleteShift(${s.id},'${esc(s.name)}')\">Hapus</button>`;",
  "    html += `</div>`;",
  "  });",
  "  html += `</div>`;",
  "  if (leader) html += `<button class=\"btn\" onclick=\"editShift(null)\">+ Buat Shift Custom</button>`;",
  "  app.innerHTML = html;",
  "}",
  "function editShift(s){",
  "  openSheet(`<h3>${s?'Edit shift':'Buat shift custom'}</h3>",
  "    <label>Nama shift</label><input id=\"sName\" value=\"${s?esc(s.name):''}\" placeholder=\"Contoh: Middle\">",
  "    <div class=\"grid2\">",
  "      <div><label>Jam masuk</label><input id=\"sStart\" type=\"time\" value=\"${s?esc(s.start_time):''}\"></div>",
  "      <div><label>Jam pulang (boleh kosong)</label><input id=\"sEnd\" type=\"time\" value=\"${s?esc(s.end_time):''}\"></div>",
  "    </div>",
  "    <label>Warna badge</label><input id=\"sColor\" type=\"color\" value=\"${s?esc(s.color):'#0d9488'}\">",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" onclick=\"saveShift(${s?s.id:'null'})\">Simpan</button>",
  "    <button class=\"btn secondary\" onclick=\"closeSheet()\">Batal</button>`);",
  "}",
  "async function saveShift(id){",
  "  try{",
  "    await api('/api/shifts/save', {id, name:$('#sName').value, startTime:$('#sStart').value,",
  "      endTime:$('#sEnd').value, color:$('#sColor').value});",
  "    closeSheet(); viewShifts();",
  "  }catch(e){ showError(e); }",
  "}",
  "async function deleteShift(id, name){",
  "  if (!confirm(`Hapus shift ${name}? Jadwal yang memakai shift ini ikut kosong.`)) return;",
  "  await api('/api/shifts/delete', {id}); viewShifts();",
  "}",
  "",
  "// Perkecil foto tema di browser: sisi terpanjang maks 1080px, JPEG,",
  "// target di bawah batas server 700KB (turunkan kualitas/ukuran bila perlu).",
  "async function compressThemePhoto(file){",
  "  if (!file.type.startsWith('image/')) throw new Error('File itu bukan gambar. Pilih foto dari galeri ya.');",
  "  const url = URL.createObjectURL(file);",
  "  try{",
  "    const img = await new Promise((resolve, reject)=>{",
  "      const im = new Image();",
  "      im.onload = ()=>resolve(im); im.onerror = ()=>reject(new Error('Foto tidak bisa dibaca. Coba foto lain ya.'));",
  "      im.src = url;",
  "    });",
  "    for (const [maxSide, quality] of [[1080,.82],[1080,.68],[900,.62],[720,.58]]){",
  "      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));",
  "      const canvas = document.createElement('canvas');",
  "      canvas.width = Math.max(1, Math.round(img.naturalWidth*scale));",
  "      canvas.height = Math.max(1, Math.round(img.naturalHeight*scale));",
  "      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);",
  "      const blob = await new Promise(r=>canvas.toBlob(r, 'image/jpeg', quality));",
  "      if (blob && blob.size <= 650*1024)",
  "        return await new Promise((resolve, reject)=>{",
  "          const fr = new FileReader();",
  "          fr.onload = ()=>resolve(fr.result); fr.onerror = ()=>reject(new Error('Foto gagal diproses.'));",
  "          fr.readAsDataURL(blob);",
  "        });",
  "    }",
  "    throw new Error('Foto terlalu besar sesudah diperkecil. Coba foto lain ya.');",
  "  } finally { URL.revokeObjectURL(url); }",
  "}",
  "",
  "// ---------- profil ----------",
  "function viewProfile(){",
  "  app.innerHTML = `<div class=\"card\"><h2>Profil</h2>",
  "    <div class=\"rowitem\"><span class=\"avatar\">${esc((me.displayName||me.name)[0].toUpperCase())}</span>",
  "    <div class=\"grow\"><b>${esc(me.displayName||me.name)}</b><br><span class=\"muted\">${me.role==='owner'?'Pemilik Toko':me.isMain?'Leader utama':roleLabel(me.role)}${me.store?' • '+esc(me.store.name):''}<br>nama login: ${esc(me.name)}</span></div></div>",
  "    <label>Nama tampilan saya</label><input id=\"myDisplayName\" maxlength=\"40\" value=\"${esc(me.ownDisplayName||'')}\" placeholder=\"${esc(me.name)}\">",
  "    <p class=\"muted\" style=\"margin-top:8px\">Nama ini yang tampil di jadwal. Nama login tetap dipakai untuk masuk. Kosongkan untuk kembali memakai nama login.</p>",
  "    <div class=\"error\" id=\"errName\"></div><div class=\"okmsg\" id=\"okName\"></div>",
  "    <button class=\"btn secondary\" id=\"saveDisplayName\">Simpan Nama Tampilan</button>",
  "    <label>Tema tampilan</label>",
  "    <div class=\"themepick\">${THEMES.map(([id,label,sw])=>`",
  "      <button type=\"button\" class=\"themeopt ${(me.theme||'gelap')===id?'selected':''}\" data-theme-opt=\"${id}\">",
  "        <span class=\"swatch\" style=\"background:${sw}\"></span>${label}",
  "      </button>`).join('')}",
  "      <button type=\"button\" class=\"themeopt ${me.theme==='foto'?'selected':''}\" id=\"themeFotoOpt\">",
  "        <span class=\"swatch photo\" ${me.hasPhotoTheme?`style=\"background-image:url('/api/me/theme-photo?v=${me.photoThemeAt||0}')\"`:'style=\"background:linear-gradient(135deg,#0d9488,#db2777)\"'}></span>Foto saya",
  "      </button>",
  "    </div>",
  "    <input type=\"file\" id=\"themePhotoFile\" accept=\"image/*\" class=\"hidden\">",
  "    <button type=\"button\" class=\"btn secondary\" id=\"pickThemePhoto\">${me.hasPhotoTheme?'Ganti Foto Tema':'Upload Foto dari Galeri'}</button>",
  "    ${me.hasPhotoTheme?'<button type=\"button\" class=\"btn secondary\" id=\"deleteThemePhoto\">Hapus Foto Tema</button>':''}",
  "    <p class=\"muted\" style=\"margin-top:8px\">Tema ini hanya untuk akunmu dan tersimpan di akun, jadi ikut saat kamu masuk di HP lain. Teman satu toko tidak ikut berubah. Foto tema diperkecil otomatis di HP sebelum dikirim, dan hanya kamu yang bisa melihatnya.</p>",
  "    <div class=\"error\" id=\"errTheme\"></div><div class=\"okmsg\" id=\"okTheme\"></div>",
  "    <label>Notifikasi</label>",
  "    <div class=\"switchrow\"><input type=\"checkbox\" id=\"notifSound\" ${me.notifSound===false?'':'checked'}>",
  "      <span>Suara notifikasi (tukar shift, request, pengingat)</span></div>",
  "    <button type=\"button\" class=\"btn secondary\" id=\"enablePush\">Aktifkan Notifikasi di HP Ini</button>",
  "    <button type=\"button\" class=\"btn secondary\" id=\"testSound\">Coba Bunyi Notifikasi</button>",
  "    <p class=\"muted\" style=\"margin-top:8px\">Aktifkan notifikasi supaya tetap dapat pemberitahuan walau aplikasi ditutup. HP akan minta izin dulu.</p>",
  "    <div class=\"error\" id=\"errNotif\"></div><div class=\"okmsg\" id=\"okNotif\"></div>",
  "    <div id=\"recoveryPending\"></div>",
  "    <label>Saran &amp; Request Fitur</label>",
  "    <textarea id=\"appSuggestion\" maxlength=\"500\" rows=\"3\" placeholder=\"Contoh: minta fitur absen GPS / pengingat sebelum shift\"></textarea>",
  "    <p class=\"muted\" style=\"margin-top:8px\">Saran pengembangan aplikasi terkirim tanpa nama orang dan tanpa nama toko; yang terbaca pembuat aplikasi hanya isi saran dan peranmu.</p>",
  "    <div class=\"error\" id=\"errSuggestion\"></div><div class=\"okmsg\" id=\"okSuggestion\"></div>",
  "    <button type=\"button\" class=\"btn secondary\" id=\"sendSuggestion\">Kirim Saran</button>",
  "    ${isManager(me) && me.leaderCount < 2 ? `<p class=\"muted\" style=\"margin-top:10px\">⚠️ Tokomu baru punya satu pengelola. Tambah co-leader di menu Karyawan biar aman: kalau kamu lupa sandi, kode pemulihannya muncul di akun pengelola lain.</p>` : ''}",
  "    ${me.store && me.store.inviteCode ? `<p class=\"muted\">Kode undangan tokomu:</p><div class=\"codebox\">${esc(me.store.inviteCode)}</div>` : ''}",
  "    ${passField('oldPass','Sandi lama')}",
  "    ${passField('newPass2','Sandi baru (minimal 4 karakter, tanpa batas)')}",
  "    <div class=\"error\" id=\"err\"></div><div class=\"okmsg\" id=\"ok\"></div>",
  "    <button class=\"btn\" id=\"changePass\">Ganti Sandi</button>",
  "    <button class=\"btn danger\" id=\"logout\">Keluar</button></div>`;",
  "  $('#saveDisplayName').onclick = async ()=>{",
  "    try{",
  "      const r = await api('/api/me/display-name', {displayName:$('#myDisplayName').value});",
  "      me.ownDisplayName = $('#myDisplayName').value.trim(); me.displayName = r.displayName;",
  "      enterApp(); alert('Nama tampilan tersimpan.');",
  "    }catch(e){ $('#errName').textContent=e.message; }",
  "  };",
  "  document.querySelectorAll('[data-theme-opt]').forEach(b=>{",
  "    b.onclick = async ()=>{",
  "      const t = b.dataset.themeOpt;",
  "      try{",
  "        const r = await api('/api/me/theme', {theme:t});",
  "        applyTheme(r.theme);",
  "        document.querySelectorAll('[data-theme-opt]').forEach(x=>x.classList.toggle('selected', x.dataset.themeOpt===r.theme)); $('#themeFotoOpt').classList.remove('selected');",
  "        $('#okTheme').textContent = 'Tema tersimpan.'; $('#errTheme').textContent='';",
  "      }catch(e){ $('#errTheme').textContent = e.message; }",
  "    };",
  "  });",
  "  const markThemeSelected = ()=>{",
  "    document.querySelectorAll('[data-theme-opt]').forEach(x=>x.classList.toggle('selected', x.dataset.themeOpt===me.theme));",
  "    $('#themeFotoOpt').classList.toggle('selected', me.theme==='foto');",
  "  };",
  "  $('#themeFotoOpt').onclick = async ()=>{",
  "    if (!me.hasPhotoTheme) { $('#themePhotoFile').click(); return; }",
  "    try{",
  "      const r = await api('/api/me/theme', {theme:'foto'});",
  "      applyTheme(r.theme); markThemeSelected();",
  "      $('#okTheme').textContent = 'Tema foto tersimpan.'; $('#errTheme').textContent='';",
  "    }catch(e){ $('#errTheme').textContent = e.message; }",
  "  };",
  "  $('#pickThemePhoto').onclick = ()=>$('#themePhotoFile').click();",
  "  $('#themePhotoFile').onchange = async (ev)=>{",
  "    const file = ev.target.files && ev.target.files[0];",
  "    ev.target.value = '';",
  "    if (!file) return;",
  "    $('#okTheme').textContent = 'Memperkecil dan mengupload foto…'; $('#errTheme').textContent='';",
  "    try{",
  "      const dataUrl = await compressThemePhoto(file);",
  "      const r = await api('/api/me/theme-photo', {image:dataUrl});",
  "      me.hasPhotoTheme = true; me.photoThemeAt = r.photoThemeAt;",
  "      applyTheme('foto'); viewProfile();",
  "      $('#okTheme').textContent = 'Foto tema tersimpan.';",
  "    }catch(e){ $('#okTheme').textContent=''; $('#errTheme').textContent = e.message; }",
  "  };",
  "  const delPhotoBtn = $('#deleteThemePhoto');",
  "  if (delPhotoBtn) delPhotoBtn.onclick = async ()=>{",
  "    if (!confirm('Hapus foto tema? Tampilan kembali ke tema Gelap.')) return;",
  "    try{",
  "      const r = await api('/api/me/theme-photo/delete', {});",
  "      me.hasPhotoTheme = false; me.photoThemeAt = 0;",
  "      applyTheme(r.theme); viewProfile();",
  "      $('#okTheme').textContent = 'Foto tema dihapus.';",
  "    }catch(e){ $('#errTheme').textContent = e.message; }",
  "  };",
  "  $('#changePass').onclick = async ()=>{",
  "    try{",
  "      await api('/api/me/password', {oldPassword:$('#oldPass').value, newPassword:$('#newPass2').value});",
  "      $('#ok').textContent='Sandi berhasil diganti.'; $('#err').textContent='';",
  "    }catch(e){ showError(e); }",
  "  };",
  "  $('#notifSound').onchange = async (ev)=>{",
  "    try {",
  "      const r = await api('/api/me/notif-sound', {enabled:ev.target.checked});",
  "      me.notifSound = r.notifSound;",
  "      $('#okNotif').textContent = r.notifSound ? 'Suara notifikasi menyala.' : 'Suara notifikasi dimatikan.';",
  "      $('#errNotif').textContent='';",
  "    } catch(e){ $('#errNotif').textContent=e.message; }",
  "  };",
  "  $('#enablePush').onclick = async ()=>{",
  "    try {",
  "      await enablePushNotifications();",
  "      $('#okNotif').textContent = 'Notifikasi HP aktif. Pemberitahuan tetap masuk walau aplikasi ditutup.';",
  "      $('#errNotif').textContent='';",
  "      playNotifSound('swap_request');",
  "    } catch(e){ $('#errNotif').textContent=e.message; $('#okNotif').textContent=''; }",
  "  };",
  "  $('#testSound').onclick = ()=>{ const keep=me.notifSound; me.notifSound=true; playNotifSound('swap_request'); setTimeout(()=>playNotifSound('reminder'),700); me.notifSound=keep; };",
  "  $('#sendSuggestion').onclick = async ()=>{",
  "    try {",
  "      const r = await api('/api/suggestions', {text:$('#appSuggestion').value});",
  "      $('#appSuggestion').value=''; $('#okSuggestion').textContent=r.message; $('#errSuggestion').textContent='';",
  "    } catch(e){ $('#errSuggestion').textContent=e.message; $('#okSuggestion').textContent=''; }",
  "  };",
  "  if (isManager(me)) (async ()=>{",
  "    try {",
  "      const rec = await api('/api/recovery/pending');",
  "      const box = $('#recoveryPending'); if (!box || !rec.pending.length) return;",
  "      box.innerHTML = `<label>🔑 Kode pemulihan sandi</label>",
  "        <p class=\"muted\">Berikan kode ini langsung ke pengelola yang lupa sandi. Berlaku 30 menit, sekali pakai.</p>`",
  "        + rec.pending.map(r=>`<div class=\"rowitem\"><div class=\"grow\"><b>${esc(r.displayName)}</b></div>",
  "            <span class=\"codebox\" style=\"margin:0;padding:8px 14px;font-size:20px\">${esc(r.code||'')}</span></div>`).join('');",
  "    } catch {}",
  "  })();",
  "  $('#logout').onclick = async ()=>{ stopNotifPolling(); await api('/api/logout', {}); me=null; tab='jadwal'; boot(); };",
  "}",
  "",
  "if ('serviceWorker' in navigator) window.addEventListener('load', ()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}));",
  "boot().catch(e=>{ app.innerHTML = `<div class=\"card\"><h2>Ada masalah</h2><p class=\"muted\">${esc(e.message)}</p></div>`; });",
  "</script>",
  "</body>",
  "</html>",
  ""
].join('\n');

// Halaman daftar saran khusus pemilik aplikasi (/saran-owner).
// Sandi dimasukkan di halaman dan dikirim lewat header, tidak di URL.
// Isinya hanya saran + tanggal + peran pengirim + angka total anonim:
// tanpa nama toko, tanpa nama orang, tanpa statistik per toko.
const ownerSuggestionsHtml = `<!DOCTYPE html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Saran & Request Fitur — Pemilik Aplikasi</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#10201a;color:#eef7f2}
main{max-width:760px;margin:0 auto;padding:18px 14px 60px}
.card{background:#183128;border:1px solid #2c5545;border-radius:16px;padding:16px;margin-bottom:14px}
.muted{color:#b7d2c4;line-height:1.5} label{display:block;margin:12px 0 6px}
input{width:100%;box-sizing:border-box;padding:13px;border-radius:12px;border:1px solid #3a6b57;background:#0d1d16;color:#fff;font-size:16px}
button{padding:11px 16px;border:none;border-radius:12px;background:#0d9488;color:#fff;font-weight:700;cursor:pointer;margin:8px 8px 0 0}
button.secondary{background:#24473a} button.danger{background:#b91c1c}
.pill{font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;background:#713f12;color:#fde68a}
.pill.done{background:#14532d;color:#86efac}.pill.rejected{background:#450a0a;color:#fca5a5}
.error{color:#fca5a5;min-height:20px;margin-top:10px}
</style></head><body><main>
<div class="card"><h1>Saran &amp; Request Fitur</h1>
<p class="muted">Halaman khusus pemilik aplikasi. Yang tampil hanya isi saran, tanggal, dan peran pengirim (Pemilik Toko/Leader/Crew), plus angka total pemakai. Nama toko dan nama orang tidak ditampilkan.</p>
<label>Sandi pemilik aplikasi</label>
<input id="pw" type="password" autocomplete="current-password" placeholder="Sandi dari OWNER_PASSWORD">
<button id="load">Buka Daftar Saran</button>
<div class="error" id="err"></div><p class="muted" id="stats"></p></div>
<div id="list"></div>
</main><script>
const $=s=>document.querySelector(s);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(path, body){
  const r=await fetch(path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json','X-Owner-Password':$('#pw').value},body:body?JSON.stringify(body):undefined});
  const d=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(d.error||'Gagal membuka daftar saran.');
  return d;
}
function statusLabel(st){return st==='done'?'Sudah dibuat':st==='rejected'?'Ditolak':'Menunggu';}
async function load(){
  $('#err').textContent='';
  try{
    const d=await api('/api/owner/suggestions');
    $('#stats').textContent='Sudah dipakai '+d.stats.stores+' toko • '+d.stats.people+' orang';
    $('#list').innerHTML=d.suggestions.length?d.suggestions.map(x=>
      '<div class="card"><p>'+esc(x.text)+'</p><p class="muted">'+esc(x.senderRoleLabel)+' • '+
      new Date(x.createdAt).toLocaleString('id-ID')+' <span class="pill '+esc(x.status)+'">'+statusLabel(x.status)+'</span></p>'+
      '<button onclick="decide('+x.id+',\'done\')">Sudah dibuat</button>'+
      '<button class="danger" onclick="decide('+x.id+',\'rejected\')">Tolak</button>'+
      (x.status!=='pending'?'<button class="secondary" onclick="decide('+x.id+',\'pending\')">Buka lagi</button>':'')+
      '</div>').join('')
      :'<div class="card"><p class="muted">Belum ada saran masuk.</p></div>';
  }catch(e){$('#err').textContent=e.message;$('#list').innerHTML='';}
}
async function decide(id,decision){
  try{await api('/api/owner/suggestions/decide',{id,decision});load();}
  catch(e){$('#err').textContent=e.message;}
}
$('#load').onclick=load;
$('#pw').addEventListener('keydown',e=>{if(e.key==='Enter')load();});
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (url.pathname === '/saran-owner') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
        'Cache-Control': 'no-store' });
      return res.end(ownerSuggestionsHtml);
    }
    if (url.pathname === '/manifest.webmanifest') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(manifestJson);
    }
    if (url.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
      return res.end(serviceWorkerJs);
    }
    if (url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
      return res.end(iconPng(url.pathname === '/icon-192.png' ? 192 : 512));
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    res.end(indexHtml);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) err(res, 500, 'Terjadi kesalahan di server.');
  }
});
server.listen(PORT, () => console.log(`Jadwal Shift (banyak toko) jalan di http://localhost:${PORT} (db: ${DB_PATH})`));
