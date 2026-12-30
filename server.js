// Pengatur Jadwal Shift — versi web mandiri, banyak toko (multi-tenant)
// Siapa pun bisa membuat toko sendiri; tiap toko punya leader, crew,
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
    role TEXT NOT NULL DEFAULT 'crew',          -- leader | crew
    status TEXT NOT NULL DEFAULT 'pending',     -- pending | active | rejected | kicked
    display_name TEXT,                          -- nama tampilan pilihan user sendiri
    leader_alias TEXT,                          -- nama panggilan khusus di mata leader toko
    theme TEXT NOT NULL DEFAULT 'gelap',        -- tema tampilan pilihan user sendiri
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
const THEMES = ['gelap', 'terang', 'biru'];
const validTheme = (t) => THEMES.includes(t);
const themeOf = (u) => (u && validTheme(u.theme) ? u.theme : 'gelap');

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
    `SELECT u.*, s.name AS store_name, s.invite_code AS store_code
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
  if (viewer && viewer.role === 'leader' && viewer.id !== u.id && u.leader_alias) return u.leader_alias;
  return u.display_name || u.name;
}
function publicUser(u, viewer) {
  const out = { id: u.id, name: u.name, displayName: effectiveName(u, viewer),
    ownDisplayName: u.display_name || '', role: u.role, status: u.status, isMain: !!u.is_main };
  // Alias hanya dikirim ke leader toko itu, tidak ke crew.
  if (viewer && viewer.role === 'leader') out.leaderAlias = u.leader_alias || '';
  return out;
}
function publicMe(u) {
  const me = publicUser(u, u);
  me.theme = themeOf(u);
  me.swapBadge = swapActionCount(u);
  me.store = { id: u.store_id, name: u.store_name };
  // Kode undangan hanya ditunjukkan ke leader toko itu.
  if (u.role === 'leader') me.store.inviteCode = formatCode(u.store_code);
  return me;
}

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
    .get(u.store_id, u.id, u.role === 'leader' ? 1 : 0);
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
    canLeaderDecide: sw.status === 'waiting_leader' && viewer.role === 'leader',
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (ch) => { data += ch; if (data.length > 65536) req.destroy(); });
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

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  const me = sessionUser(req);
  const needLogin = () => { if (!me) { err(res, 401, 'Silakan masuk dulu.'); return true; } return false; };
  const needLeader = () => {
    if (needLogin()) return true;
    if (me.role !== 'leader') { err(res, 403, 'Hanya leader yang bisa mengubah ini.'); return true; }
    return false;
  };
  let body = {};
  if (method === 'POST') { try { body = await readBody(req); } catch { return err(res, 400, 'Data tidak valid.'); } }

  // status awal: siapa yang sedang masuk (dan tokonya)
  if (p === '/api/state' && method === 'GET') {
    return send(res, 200, { ok: true, me: me ? publicMe(me) : null });
  }

  // buat toko baru: pembuatnya jadi leader utama toko itu
  if (p === '/api/stores/create' && method === 'POST') {
    if (!validStoreName(body.storeName)) return err(res, 400, 'Nama toko minimal 2 karakter.');
    if (!validName(body.name)) return err(res, 400, 'Nama leader minimal 2 karakter.');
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
         VALUES (?,?,?,?,'leader','active',1,?)`)
        .run(storeId, body.name.trim(), nameKey(body.name), hashPassword(body.password), now());
      userId = Number(u.lastInsertRowid);
      seedShifts(storeId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const token = createSession(userId);
    return send(res, 200,
      { ok: true, storeName: body.storeName.trim(), inviteCode: formatCode(code) },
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
    return send(res, 200, { ok: true, me: publicMe(me), users: users.map(u => publicUser(u, me)), shifts, assignments, holidays });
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
    const role = body.role === 'leader' ? 'leader' : 'crew';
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
      const role = body.decision === 'leader' ? 'leader' : 'crew';
      db.prepare("UPDATE users SET status='active', role=? WHERE id=?").run(role, u.id);
    }
    return send(res, 200, { ok: true });
  }

  // ubah level crew <-> leader (leader utama toko tidak bisa diturunkan)
  if (p === '/api/users/role' && method === 'POST') {
    if (needLeader()) return;
    const u = db.prepare("SELECT * FROM users WHERE id=? AND store_id=? AND status='active'")
      .get(body.userId, me.store_id);
    if (!u) return err(res, 404, 'Karyawan tidak ditemukan di toko ini.');
    if (u.is_main) return err(res, 403, 'Leader utama tidak bisa diturunkan.');
    const role = body.role === 'leader' ? 'leader' : 'crew';
    db.prepare('UPDATE users SET role=? WHERE id=?').run(role, u.id);
    return send(res, 200, { ok: true });
  }

  // kick: tidak bisa login lagi, hilang dari jadwal aktif, sesi dimatikan
  if (p === '/api/users/kick' && method === 'POST') {
    if (needLeader()) return;
    const u = db.prepare('SELECT * FROM users WHERE id=? AND store_id=?').get(body.userId, me.store_id);
    if (!u) return err(res, 404, 'Karyawan tidak ditemukan di toko ini.');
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
    if (!u || u.is_main) return err(res, 403, 'Tidak bisa reset sandi akun ini.');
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
    if (!validTheme(body.theme)) return err(res, 400, 'Tema tidak dikenal. Pilih Gelap, Terang, atau Biru Malam.');
    db.prepare('UPDATE users SET theme=? WHERE id=?').run(body.theme, me.id);
    return send(res, 200, { ok: true, theme: body.theme });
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
    const rows = me.role === 'leader'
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
    return send(res, 200, { ok: true, swap: publicSwap(swapRow(sw.id, me.store_id), me) });
  }

  return err(res, 404, 'Tidak ditemukan.');
}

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
  "<style>",
  "  /* Tema tampilan per user: gelap (bawaan) / terang / biru malam.",
  "     Warna badge shift custom tetap warna pilihan leader (inline style). */",
  "  :root, html[data-theme=\"gelap\"]{",
  "    --bg:#0b1512; --card:#13211c; --input:#0e1a16; --border:#22362e; --border2:#2c463c;",
  "    --text:#e8f0ec; --muted:#9db4aa; --label:#c7d8d0; --accent:#2dd4bf; --btn:#0d9488;",
  "    --header:linear-gradient(135deg,#0f766e,#115e59); --header-text:#fff;",
  "    --nav-bg:#0e1a16; --nav-text:#8aa79a; --table-bg:#101d18; --row:#1d2f28;",
  "    --secondary:#1d332b; --secondary-text:#d7e6de; --code-bg:#0e1a16; --code-text:#5eead4;",
  "    --error:#f87171; --ok:#34d399; --today:rgba(13,148,136,.16); --sheet:#13211c;",
  "    --empty:#5f7a6e; --shadow:0 6px 18px rgba(0,0,0,.35); --own:rgba(45,212,191,.08);",
  "  }",
  "  html[data-theme=\"terang\"]{",
  "    --bg:#eef4f1; --card:#ffffff; --input:#f4f8f6; --border:#d7e3dc; --border2:#b9cec2;",
  "    --text:#17302a; --muted:#5b7268; --label:#33544a; --accent:#0f766e; --btn:#0d9488;",
  "    --header:linear-gradient(135deg,#0f766e,#0d9488); --header-text:#fff;",
  "    --nav-bg:#ffffff; --nav-text:#5b7268; --table-bg:#ffffff; --row:#e3ede8;",
  "    --secondary:#e2efe9; --secondary-text:#14532d; --code-bg:#f0fdf9; --code-text:#0f766e;",
  "    --error:#b91c1c; --ok:#15803d; --today:rgba(13,148,136,.13); --sheet:#ffffff;",
  "    --empty:#8aa79a; --shadow:0 6px 18px rgba(15,60,50,.12); --own:rgba(13,148,136,.09);",
  "  }",
  "  html[data-theme=\"biru\"]{",
  "    --bg:#0a1128; --card:#131c3a; --input:#0d1530; --border:#26335f; --border2:#35477e;",
  "    --text:#e6ebff; --muted:#9fb0dd; --label:#c3cff5; --accent:#7dd3fc; --btn:#2563eb;",
  "    --header:linear-gradient(135deg,#1e3a8a,#2563eb); --header-text:#fff;",
  "    --nav-bg:#0d1530; --nav-text:#8fa3d9; --table-bg:#101a38; --row:#22315e;",
  "    --secondary:#1d2a52; --secondary-text:#dbe7ff; --code-bg:#0d1530; --code-text:#7dd3fc;",
  "    --error:#fca5a5; --ok:#6ee7b7; --today:rgba(37,99,235,.25); --sheet:#131c3a;",
  "    --empty:#7286b8; --shadow:0 6px 18px rgba(0,0,0,.45); --own:rgba(125,211,252,.10);",
  "  }",
  "  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}",
  "  body{margin:0;font-family:system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;background:var(--bg);color:var(--text);transition:background .2s,color .2s}",
  "  header{background:var(--header);color:var(--header-text);padding:18px 16px 14px;border-radius:0 0 20px 20px;box-shadow:var(--shadow)}",
  "  header h1{margin:0;font-size:24px;letter-spacing:.2px}",
  "  header .sub{opacity:.88;font-size:14px;margin-top:2px}",
  "  main{padding:14px 14px 96px;max-width:760px;margin:0 auto}",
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
  "  .tablewrap{overflow-x:auto;border:1px solid var(--border);border-radius:16px;background:var(--table-bg);box-shadow:var(--shadow);-webkit-overflow-scrolling:touch}",
  "  table{border-collapse:separate;border-spacing:0;min-width:680px;width:100%}",
  "  th,td{padding:9px 7px;text-align:center;border-bottom:1px solid var(--row);font-size:14px;vertical-align:middle}",
  "  thead th{background:var(--card);border-bottom:2px solid var(--border);padding:11px 7px}",
  "  th .dayname{display:block;font-size:12px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:var(--muted)}",
  "  th .daynum{display:block;font-size:19px;font-weight:800;line-height:1.15}",
  "  th .todaypill{display:inline-block;background:var(--btn);color:#fff;font-size:11px;font-weight:800;border-radius:999px;padding:2px 9px;margin-top:3px}",
  "  th .holpill{display:inline-block;background:#92400e;color:#fde68a;font-size:11px;font-weight:800;border-radius:999px;padding:2px 9px;margin-top:3px}",
  "  th.today,td.today{background:var(--today)}",
  "  th.holiday .daynum{color:#d97706}",
  "  tbody tr:last-child td{border-bottom:none}",
  "  tbody tr.ownrow td{background:var(--own)}",
  "  tbody tr.ownrow td.today{background:var(--today)}",
  "  td.name,th.name{text-align:left;min-width:148px;position:sticky;left:0;background:var(--table-bg);z-index:2;box-shadow:6px 0 10px -6px rgba(0,0,0,.35)}",
  "  thead th.name{background:var(--card)}",
  "  tbody tr.ownrow td.name{background:var(--card)}",
  "  td.name .who{display:flex;align-items:center;gap:9px}",
  "  td.name .who b{font-size:15px;line-height:1.2}",
  "  td.name .role{font-size:12px;color:var(--muted)}",
  "  .avatar{display:inline-flex;width:34px;height:34px;flex:none;border-radius:50%;background:#ea580c;color:#fff;align-items:center;justify-content:center;font-weight:800;margin-right:8px;vertical-align:middle}",
  "  td.name .avatar{margin-right:0}",
  "  .cell{width:100%;min-width:76px;min-height:48px;border:1.5px dashed var(--border2);border-radius:12px;background:transparent;color:var(--empty);font-size:18px;cursor:pointer;padding:6px 4px}",
  "  .cell.filled{border:none;color:#fff;font-weight:800;font-size:13.5px;line-height:1.25;text-shadow:0 1px 2px rgba(0,0,0,.35);box-shadow:0 3px 8px rgba(0,0,0,.22)}",
  "  .cell.filled .celltime{display:block;font-size:12px;font-weight:700;opacity:.92}",
  "  .cell:disabled{cursor:default;opacity:1}",
  "  .cell.emptycrew{border-color:transparent;font-size:15px}",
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
  "  .themeopt{border:2px solid var(--border2);border-radius:14px;background:var(--input);color:var(--text);padding:10px 6px;cursor:pointer;font-size:14px;font-weight:700}",
  "  .themeopt .swatch{display:block;height:34px;border-radius:9px;margin-bottom:7px;border:1px solid rgba(0,0,0,.18)}",
  "  .themeopt.selected{border-color:var(--accent);outline:2px solid var(--accent);outline-offset:1px}",
  "</style>",
  "</head>",
  "<body>",
  "<header>",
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
  "let me = null, tab = 'jadwal', weekOffset = 0, board = null, userList = [], swapData = null;",
  "const THEMES = [['gelap','Gelap'],['terang','Terang'],['biru','Biru Malam']];",
  "function applyTheme(t){",
  "  const valid = THEMES.some(x=>x[0]===t) ? t : 'gelap';",
  "  document.documentElement.dataset.theme = valid;",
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
  "  try { const s = await api('/api/state'); if (s.me) { setSwapBadge(s.me.swapBadge); applyTheme(s.me.theme); } }",
  "  catch {}",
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
  "  me = s.me;",
  "  applyTheme(me ? me.theme : 'gelap');",
  "  setSwapBadge(me ? me.swapBadge : 0);",
  "  if (me) return enterApp();",
  "  viewHome();",
  "}",
  "function viewHome(){",
  "  shellAuth(`<div class=\"card\">",
  "    <h2>Selamat datang</h2>",
  "    <p class=\"muted\">Pengatur jadwal shift untuk toko apa pun. Tiap toko punya leader, crew, dan jadwal sendiri-sendiri.</p>",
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
  "  applyTheme('gelap'); setSwapBadge(0);",
  "  $('#bottomNav').classList.add('hidden');",
  "  $('#weekNav').classList.add('hidden');",
  "  $('#headerSub').textContent = 'Shift karyawan, semua toko bisa pakai';",
  "  app.innerHTML = html;",
  "}",
  "function viewCreateStore(){",
  "  shellAuth(`<div class=\"card\">",
  "    <h2>Buat toko baru</h2>",
  "    <p class=\"muted\">Kamu jadi leader utama di tokomu sendiri. Setelah toko dibuat, kamu dapat kode undangan untuk crew-mu daftar.</p>",
  "    <label>Nama toko</label><input id=\"storeName\" placeholder=\"Contoh: Toko Berkah\">",
  "    <label>Nama leader</label><input id=\"name\" autocomplete=\"username\" placeholder=\"Nama kamu\">",
  "    ${passField('pass','Sandi (minimal 4 karakter, tanpa batas)')}",
  "    ${passField('pass2','Ulangi sandi')}",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" id=\"go\">Buat Toko &amp; Masuk</button>",
  "    <button class=\"link\" id=\"back\">← Kembali</button>",
  "    <p class=\"muted\" style=\"margin-top:12px\">Shift bawaan Pagi, Middle, Siang, dan Libur langsung dibuat untuk tokomu. Jaga sandi leader baik-baik.</p>",
  "  </div>`);",
  "  $('#back').onclick = viewHome;",
  "  $('#go').onclick = async () => {",
  "    try {",
  "      if ($('#pass').value !== $('#pass2').value) throw new Error('Sandi ulangan tidak sama.');",
  "      const r = await api('/api/stores/create', {storeName:$('#storeName').value, name:$('#name').value, password:$('#pass').value});",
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
  "    <button class=\"link\" id=\"toRegister\">Belum punya akun? Daftar jadi crew</button><br>",
  "    <button class=\"link\" id=\"back\">← Kembali</button>",
  "  </div>`);",
  "  $('#back').onclick = viewHome;",
  "  $('#go').onclick = async () => {",
  "    try { await api('/api/login', {storeCode:$('#storeCode').value, name:$('#name').value, password:$('#pass').value}); boot(); }",
  "    catch(e){ showError(e); }",
  "  };",
  "  $('#toRegister').onclick = viewRegister;",
  "}",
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
  "  $('#headerSub').textContent = `${me.store ? me.store.name + ' • ' : ''}` + (me.displayName||me.name) + ` • ${me.role==='leader'?'Leader':'Crew'}`;",
  "  $('#bottomNav').classList.remove('hidden');",
  "  document.querySelectorAll('#bottomNav button').forEach(b=>{",
  "    b.classList.toggle('active', b.dataset.tab===tab);",
  "    b.onclick=()=>{ tab=b.dataset.tab; enterApp(); };",
  "  });",
  "  $('#weekNav').classList.toggle('hidden', tab!=='jadwal');",
  "  applyTheme(me.theme); setSwapBadge(me.swapBadge);",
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
  "  const leader = me.role==='leader';",
  "  const nowD = new Date();",
  "",
  "  let html = `<div class=\"card todaycard\"><div class=\"grow\">",
  "      <div class=\"muted\">Hari ini, ${DAYS[(nowD.getDay()+6)%7]} ${nowD.getDate()} ${MONTHS[nowD.getMonth()]} ${nowD.getFullYear()}</div>",
  "      <h2 style=\"margin-top:4px\">${myToday ? 'Jadwalmu hari ini' : 'Jadwalmu hari ini belum diatur'}</h2>",
  "    </div>${myToday ? `<span class=\"todaybadge\" style=\"background:${esc(myToday.color)}\">${esc(myToday.name)}${myToday.start_time?' '+myToday.start_time.replace(':','.') : ''}</span>` : ''}</div>`;",
  "  html += `<div class=\"legend\"><span class=\"legendtitle\">Jenis shift</span>${board.shifts.map(s=>",
  "    `<span class=\"badge\" style=\"background:${esc(s.color)}\">${esc(s.name)}${s.start_time?' '+s.start_time.replace(':','.') : ''}</span>`).join('')}</div>`;",
  "  html += `<div class=\"tablewrap\"><table><thead><tr><th class=\"name\">Karyawan</th>`;",
  "  days.forEach((d,i)=>{",
  "    const ds=dateStr(d), hol=board.holidays.includes(ds), isToday=ds===todayStr;",
  "    html += `<th class=\"${isToday?'today':''} ${hol?'holiday':''}\" ${leader?`onclick=\"toggleHoliday('${ds}',${hol})\" style=\"cursor:pointer\" title=\"Ketuk untuk libur toko\"`:''}>",
  "      <span class=\"dayname\">${DAYS_SHORT[i]}</span><span class=\"daynum\">${d.getDate()}</span>${isToday?'<span class=\"todaypill\">Hari ini</span>':''}${hol?'<span class=\"holpill\">🏖️ Libur toko</span>':''}</th>`;",
  "  });",
  "  html += `</tr></thead><tbody>`;",
  "  board.users.forEach(u=>{",
  "    const own = u.id===me.id;",
  "    html += `<tr class=\"${own?'ownrow':''}\"><td class=\"name\"><span class=\"who\"><span class=\"avatar\">${esc((u.displayName||u.name)[0].toUpperCase())}</span><span><b>${esc(u.displayName||u.name)}</b>${own?' <span class=\"muted\">(kamu)</span>':''}<br><span class=\"role\">${u.role==='leader'?'Leader':'Crew'}</span></span></span></td>`;",
  "    days.forEach(d=>{",
  "      const ds=dateStr(d), sh=shiftById[assign[u.id+'|'+ds]];",
  "      if (sh) html += `<td class=\"${ds===todayStr?'today':''}\"><button class=\"cell filled\" style=\"background:${esc(sh.color)}\"",
  "        ${leader?`onclick=\"pickShift(${u.id},'${ds}')\"`: 'disabled'}>${esc(sh.name)}${sh.start_time?'<span class=\"celltime\">'+sh.start_time.replace(':','.')+'</span>' : ''}</button></td>`;",
  "      else if (leader) html += `<td class=\"${ds===todayStr?'today':''}\"><button class=\"cell\"",
  "        onclick=\"pickShift(${u.id},'${ds}')\" aria-label=\"Atur shift\">+</button></td>`;",
  "      else html += `<td class=\"${ds===todayStr?'today':''}\"><button class=\"cell emptycrew\" disabled>—</button></td>`;",
  "    });",
  "    html += `</tr>`;",
  "  });",
  "  html += `</tbody></table></div>`;",
  "  html += leader",
  "    ? `<p class=\"muted hint\">Ketuk sel <b>+</b> atau badge shift untuk mengatur jadwal. Ketuk tanggal di atas untuk menandai libur toko. Geser tabel ke samping kalau tidak muat.</p>`",
  "    : `<p class=\"muted hint\">Kamu bisa melihat jadwal di sini. Yang mengatur jadwal adalah leader. Geser tabel ke samping kalau tidak muat.</p>`;",
  "  app.innerHTML = html;",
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
  "    <p class=\"muted\">Ajukan tukar shift dengan teman: temanmu setuju dulu, lalu leader memberi persetujuan akhir. Jadwal tertukar otomatis kalau leader menyetujui.</p>`;",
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
  "  if (forLeader.length) html += `<h2 style=\"margin-top:18px\">Menunggu persetujuan leader (${forLeader.length})</h2>` + forLeader.map(swapRowHtml).join('');",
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
  "  if (me.role!=='leader'){",
  "    app.innerHTML = `<div class=\"card\"><h2>Karyawan</h2><p class=\"muted\">Menu ini khusus leader. Kamu bisa melihat jadwal di menu Jadwal.</p></div>`;",
  "    return;",
  "  }",
  "  const data = await api('/api/users');",
  "  const users = data.users; userList = users;",
  "  const pending = users.filter(u=>u.status==='pending');",
  "  const active = users.filter(u=>u.status==='active');",
  "  let html = `<div class=\"card\"><h2>Kode undangan toko</h2>",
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
  "        <button class=\"btn small danger\" onclick=\"approve(${u.id},'reject')\">Tolak</button></div>`;",
  "    });",
  "    html += `</div>`;",
  "  }",
  "  html += `<div class=\"card\"><h2>Tambah karyawan manual</h2>",
  "    <label>Nama</label><input id=\"newName\" placeholder=\"Nama karyawan\">",
  "    ${passField('newPass','Sandi awal (minimal 4 karakter)')}",
  "    <label>Level</label><select id=\"newRole\">",
  "      <option value=\"crew\">Crew (lihat saja)</option><option value=\"leader\">Leader (bisa mengatur)</option></select>",
  "    <div class=\"error\" id=\"err\"></div>",
  "    <button class=\"btn\" id=\"addUser\">+ Tambah Karyawan</button></div>`;",
  "  html += `<div class=\"card\"><h2>Karyawan aktif</h2>`;",
  "  active.forEach(u=>{",
  "    html += `<div class=\"rowitem\"><span class=\"avatar\">${esc((u.displayName||u.name)[0].toUpperCase())}</span>",
  "      <div class=\"grow\"><b>${esc(u.displayName||u.name)}</b>${u.id===me.id?' <span class=\"muted\">(kamu)</span>':''}<br><span class=\"muted\">nama login: ${esc(u.name)}</span><br>",
  "      <span class=\"muted\">${u.isMain?'Leader utama':u.role==='leader'?'Leader':'Crew'}</span></div>",
  "      <span class=\"pill ${u.role==='crew'?'crew':''}\">${u.role==='leader'?'Leader':'Crew'}</span>`;",
  "    if (u.id!==me.id) html += `<button class=\"btn small secondary\" onclick=\"renameAlias(${u.id})\">Ganti Nama Tampilan</button>`;",
  "    if (!u.isMain && u.id!==me.id){",
  "      html += `<button class=\"btn small secondary\" onclick=\"setRole(${u.id},'${u.role==='leader'?'crew':'leader'}')\">${u.role==='leader'?'Jadikan Crew':'Jadikan Leader'}</button>",
  "        <button class=\"btn small secondary\" onclick=\"resetPass(${u.id})\">Reset Sandi</button>",
  "        <button class=\"btn small danger\" onclick=\"kick(${u.id})\">Kick</button>`;",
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
  "async function setRole(id, role){ await api('/api/users/role', {userId:id, role}); viewUsers(); }",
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
  "    <p class=\"muted\">Nama ini hanya tampil di kamu sebagai leader. ${esc(u.name)} tetap melihat nama pilihannya sendiri, crew lain juga melihat nama pilihannya.</p>",
  "    <label>Nama tampilan versi leader</label><input id=\"aliasName\" maxlength=\"40\" value=\"${esc(u.leaderAlias||'')}\" placeholder=\"${esc(u.ownDisplayName||u.name)}\">",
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
  "  const leader = me.role==='leader';",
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
  "// ---------- profil ----------",
  "function viewProfile(){",
  "  app.innerHTML = `<div class=\"card\"><h2>Profil</h2>",
  "    <div class=\"rowitem\"><span class=\"avatar\">${esc((me.displayName||me.name)[0].toUpperCase())}</span>",
  "    <div class=\"grow\"><b>${esc(me.displayName||me.name)}</b><br><span class=\"muted\">${me.isMain?'Leader utama':me.role==='leader'?'Leader':'Crew'}${me.store?' • '+esc(me.store.name):''}<br>nama login: ${esc(me.name)}</span></div></div>",
  "    <label>Nama tampilan saya</label><input id=\"myDisplayName\" maxlength=\"40\" value=\"${esc(me.ownDisplayName||'')}\" placeholder=\"${esc(me.name)}\">",
  "    <p class=\"muted\" style=\"margin-top:8px\">Nama ini yang tampil di jadwal. Nama login tetap dipakai untuk masuk. Kosongkan untuk kembali memakai nama login.</p>",
  "    <div class=\"error\" id=\"errName\"></div><div class=\"okmsg\" id=\"okName\"></div>",
  "    <button class=\"btn secondary\" id=\"saveDisplayName\">Simpan Nama Tampilan</button>",
  "    <label>Tema tampilan</label>",
  "    <div class=\"themepick\">${THEMES.map(([id,label])=>`",
  "      <button type=\"button\" class=\"themeopt ${(me.theme||'gelap')===id?'selected':''}\" data-theme-opt=\"${id}\">",
  "        <span class=\"swatch\" style=\"background:${id==='gelap'?'linear-gradient(135deg,#0f766e 45%,#13211c 45%)':id==='terang'?'linear-gradient(135deg,#0d9488 45%,#ffffff 45%)':'linear-gradient(135deg,#2563eb 45%,#131c3a 45%)'}\"></span>${label}",
  "      </button>`).join('')}</div>",
  "    <p class=\"muted\" style=\"margin-top:8px\">Tema ini hanya untuk akunmu dan tersimpan di akun, jadi ikut saat kamu masuk di HP lain. Teman satu toko tidak ikut berubah.</p>",
  "    <div class=\"error\" id=\"errTheme\"></div><div class=\"okmsg\" id=\"okTheme\"></div>",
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
  "        document.querySelectorAll('[data-theme-opt]').forEach(x=>x.classList.toggle('selected', x.dataset.themeOpt===r.theme));",
  "        $('#okTheme').textContent = 'Tema tersimpan.'; $('#errTheme').textContent='';",
  "      }catch(e){ $('#errTheme').textContent = e.message; }",
  "    };",
  "  });",
  "  $('#changePass').onclick = async ()=>{",
  "    try{",
  "      await api('/api/me/password', {oldPassword:$('#oldPass').value, newPassword:$('#newPass2').value});",
  "      $('#ok').textContent='Sandi berhasil diganti.'; $('#err').textContent='';",
  "    }catch(e){ showError(e); }",
  "  };",
  "  $('#logout').onclick = async ()=>{ await api('/api/logout', {}); me=null; tab='jadwal'; boot(); };",
  "}",
  "",
  "boot().catch(e=>{ app.innerHTML = `<div class=\"card\"><h2>Ada masalah</h2><p class=\"muted\">${esc(e.message)}</p></div>`; });",
  "</script>",
  "</body>",
  "</html>",
  ""
].join('\n');
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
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
