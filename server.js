'use strict';
// Hackathon Hub — backend. Node >= 22.13, без внешних зависимостей. Запуск: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
// ---------- конфигурация: переменные окружения (файл .env читается, если он есть) ----------
const ROOT = __dirname;
try { process.loadEnvFile(path.join(ROOT, '.env')) } catch (e) { if (e.code !== 'ENOENT') { console.error('Не удалось прочитать .env: ' + e.message); process.exit(1) } }
const env = (k, d = '') => { const v = (process.env[k] ?? '').trim(); return v === '' ? d : v };
const flag = k => /^(1|true|yes|on)$/i.test(env(k));
const num = (k, d, min) => { const n = Number(env(k, String(d))); return Number.isFinite(n) && n >= min ? n : d };
const DATA = path.resolve(env('DATA', path.join(ROOT, 'data'))), PORT = num('PORT', 3000, 1), HOST = env('HOST');
const SECURE = flag('SECURE'), BACKUP_EVERY_H = num('BACKUP_INTERVAL_HOURS', 6, 0.01), BACKUP_KEEP = Math.floor(num('BACKUP_KEEP', 10, 1));
const ADMIN_EMAIL = env('ADMIN_EMAIL').toLowerCase(), ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '', ADMIN_NAME = env('ADMIN_NAME', 'Administrator');
const RESEND_API_KEY = env('RESEND_API_KEY'), EMAIL_FROM = env('EMAIL_FROM'), EMAIL_FROM_NAME = env('EMAIL_FROM_NAME', 'Hackathon Hub'), EMAIL_CODE_TTL_MIN = num('EMAIL_CODE_TTL_MIN', 10, 1);
const INDEX_FILES = [path.join(ROOT, 'index.html'), path.join(ROOT, 'public', 'index.html')], indexFile = () => INDEX_FILES.find(f => fs.existsSync(f));
if (!indexFile()) { console.error('Не найден index.html (ожидается в корне проекта)'); process.exit(1) }
const UP = path.join(DATA, 'uploads'), BK = path.join(DATA, 'backups'), LOG = path.join(DATA, 'errors.log');
[UP, BK].forEach(d => fs.mkdirSync(d, { recursive: true }));
const db = new DatabaseSync(path.join(DATA, 'hh.db'));
db.exec('PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;');

// ---------- утилиты ----------
const q = (s, ...a) => db.prepare(s).all(...a), one = (s, ...a) => db.prepare(s).get(...a), run = (s, ...a) => db.prepare(s).run(...a);
const tx = f => { db.exec('BEGIN IMMEDIATE'); try { const r = f(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e } };
const log = (lvl, msg) => { try { run('INSERT INTO logs(lvl,msg) VALUES(?,?)', lvl, String(msg).slice(0, 2000)); fs.appendFileSync(LOG, `${new Date().toISOString()} ${lvl} ${msg}\n`) } catch { } };
class E extends Error { constructor(c, m) { super(m); this.c = c } }
const bad = m => { throw new E(400, m) }, need = (ok, code, m) => { if (!ok) throw new E(code, m) };
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hp = (p, s = crypto.randomBytes(16).toString('hex')) => s + ':' + crypto.scryptSync(p, s, 64).toString('hex');
const cp = (p, h) => { const [s, x] = h.split(':'); return crypto.timingSafeEqual(Buffer.from(x, 'hex'), crypto.scryptSync(p, s, 64)) };
const hits = new Map();
const limit = (k, n, ms) => { const t = Date.now(), a = (hits.get(k) || []).filter(x => t - x < ms); a.push(t); hits.set(k, a); need(a.length <= n, 429, 'Слишком много запросов, попробуйте позже') };
setInterval(() => hits.clear(), 36e5).unref();

// ---------- миграции схемы (schema_version) ----------
// Правило: уже выпущенные миграции не редактируются, изменения схемы — только новой записью в конец списка.
const MIGRATIONS = [
  { v: 1, name: 'базовая схема (v1.0)', sql: `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,email TEXT UNIQUE NOT NULL,name TEXT NOT NULL,pass TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'user',banned INTEGER NOT NULL DEFAULT 0,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(tok TEXT PRIMARY KEY,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hackathons(id INTEGER PRIMARY KEY,title TEXT NOT NULL,descr TEXT,cat TEXT,starts TEXT NOT NULL,ends TEXT NOT NULL,prize INTEGER DEFAULT 0,org INTEGER NOT NULL REFERENCES users(id),created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS judges(hid INTEGER REFERENCES hackathons(id) ON DELETE CASCADE,uid INTEGER REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(hid,uid));
CREATE TABLE IF NOT EXISTS regs(hid INTEGER REFERENCES hackathons(id) ON DELETE CASCADE,uid INTEGER REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(hid,uid));
CREATE TABLE IF NOT EXISTS teams(id INTEGER PRIMARY KEY,hid INTEGER NOT NULL REFERENCES hackathons(id) ON DELETE CASCADE,name TEXT NOT NULL,lead INTEGER NOT NULL REFERENCES users(id),UNIQUE(hid,name));
CREATE TABLE IF NOT EXISTS members(hid INTEGER NOT NULL,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,UNIQUE(hid,uid));
CREATE TABLE IF NOT EXISTS invites(id INTEGER PRIMARY KEY,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,st TEXT NOT NULL DEFAULT 'pending',UNIQUE(team,uid));
CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY,team INTEGER UNIQUE NOT NULL REFERENCES teams(id) ON DELETE CASCADE,title TEXT NOT NULL,repo TEXT NOT NULL,demo TEXT,file TEXT,fname TEXT,updated TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS scores(project INTEGER REFERENCES projects(id) ON DELETE CASCADE,judge INTEGER REFERENCES users(id) ON DELETE CASCADE,idea INTEGER NOT NULL,tech INTEGER NOT NULL,design INTEGER NOT NULL,pitch INTEGER NOT NULL,PRIMARY KEY(project,judge));
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY,ts TEXT DEFAULT CURRENT_TIMESTAMP,lvl TEXT,msg TEXT);` },
  { v: 2, name: 'индексы для частых запросов', sql: `
CREATE INDEX IF NOT EXISTS idx_projects_file ON projects(file);
CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(exp);
CREATE INDEX IF NOT EXISTS idx_teams_hid ON teams(hid);
CREATE INDEX IF NOT EXISTS idx_members_team ON members(team);
CREATE INDEX IF NOT EXISTS idx_regs_uid ON regs(uid);
CREATE INDEX IF NOT EXISTS idx_judges_uid ON judges(uid);
CREATE INDEX IF NOT EXISTS idx_invites_uid ON invites(uid);
CREATE INDEX IF NOT EXISTS idx_hackathons_org ON hackathons(org);` },
  { v: 3, name: 'team discovery, mentorship and workspace', sql: `
CREATE TABLE IF NOT EXISTS profiles(uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, university TEXT DEFAULT '', faculty TEXT DEFAULT '', specialization TEXT DEFAULT '', skills TEXT DEFAULT '[]', languages TEXT DEFAULT '[]', github TEXT, portfolio TEXT, bio TEXT DEFAULT '', avatar TEXT);
CREATE TABLE IF NOT EXISTS team_posts(id INTEGER PRIMARY KEY,team INTEGER NOT NULL UNIQUE REFERENCES teams(id) ON DELETE CASCADE,descr TEXT NOT NULL,specialties TEXT NOT NULL DEFAULT '[]',slots INTEGER NOT NULL DEFAULT 1,open INTEGER NOT NULL DEFAULT 1,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS team_apps(id INTEGER PRIMARY KEY,post INTEGER NOT NULL REFERENCES team_posts(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,message TEXT DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',created TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(post,uid));
CREATE TABLE IF NOT EXISTS mentor_profiles(uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,specialization TEXT NOT NULL,experience TEXT NOT NULL,bio TEXT NOT NULL,available TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS consultations(id INTEGER PRIMARY KEY,mentor INTEGER NOT NULL REFERENCES users(id),team INTEGER NOT NULL REFERENCES teams(id),starts TEXT NOT NULL,topic TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'booked',review INTEGER,feedback TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,title TEXT NOT NULL,descr TEXT DEFAULT '',assignee INTEGER REFERENCES users(id),status TEXT NOT NULL DEFAULT 'todo',due TEXT,created_by INTEGER NOT NULL REFERENCES users(id),created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS task_comments(id INTEGER PRIMARY KEY,task INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id),body TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS team_messages(id INTEGER PRIMARY KEY,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id),body TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_profiles_university ON profiles(university); CREATE INDEX IF NOT EXISTS idx_team_posts_open ON team_posts(open); CREATE INDEX IF NOT EXISTS idx_tasks_team ON tasks(team);`, },
  { v: 4, name: 'demo day, judging, certificates, analytics and campus', sql: `
CREATE TABLE IF NOT EXISTS project_details(project INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,logo TEXT,description TEXT DEFAULT '',technologies TEXT DEFAULT '[]',video TEXT,presentation TEXT);
CREATE TABLE IF NOT EXISTS demo_slots(id INTEGER PRIMARY KEY,hid INTEGER NOT NULL REFERENCES hackathons(id) ON DELETE CASCADE,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,judge INTEGER REFERENCES users(id),starts TEXT NOT NULL,duration INTEGER NOT NULL DEFAULT 15,room TEXT DEFAULT '',published INTEGER NOT NULL DEFAULT 0,created_by INTEGER NOT NULL REFERENCES users(id),UNIQUE(hid,team));
CREATE TABLE IF NOT EXISTS judging_settings(hid INTEGER PRIMARY KEY REFERENCES hackathons(id) ON DELETE CASCADE,hidden INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS judging(project INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,judge INTEGER NOT NULL REFERENCES users(id),innovation INTEGER NOT NULL,execution INTEGER NOT NULL,design INTEGER NOT NULL,pitch INTEGER NOT NULL,comment TEXT DEFAULT '',status TEXT NOT NULL DEFAULT 'submitted',updated TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(project,judge));
CREATE TABLE IF NOT EXISTS score_reviews(id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),judge INTEGER NOT NULL REFERENCES users(id),organizer INTEGER NOT NULL REFERENCES users(id),reason TEXT NOT NULL,old_score TEXT NOT NULL,new_score TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS nominations(id INTEGER PRIMARY KEY,hid INTEGER NOT NULL REFERENCES hackathons(id) ON DELETE CASCADE,name TEXT NOT NULL,descr TEXT DEFAULT '',UNIQUE(hid,name));
CREATE TABLE IF NOT EXISTS nomination_winners(nomination INTEGER NOT NULL REFERENCES nominations(id) ON DELETE CASCADE,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,PRIMARY KEY(nomination,team));
CREATE TABLE IF NOT EXISTS certificates(id INTEGER PRIMARY KEY,uid INTEGER NOT NULL REFERENCES users(id),hid INTEGER NOT NULL REFERENCES hackathons(id),kind TEXT NOT NULL,serial TEXT NOT NULL UNIQUE,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS announcements(id INTEGER PRIMARY KEY,author INTEGER NOT NULL REFERENCES users(id),scope TEXT NOT NULL DEFAULT 'university',hid INTEGER REFERENCES hackathons(id) ON DELETE CASCADE,title TEXT NOT NULL,body TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS event_archive(id INTEGER PRIMARY KEY,hid INTEGER NOT NULL UNIQUE REFERENCES hackathons(id) ON DELETE CASCADE,archived_by INTEGER NOT NULL REFERENCES users(id),created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_demo_hid ON demo_slots(hid,starts); CREATE INDEX IF NOT EXISTS idx_announce_created ON announcements(created);`, },,
  { v: 5, name: 'email verification and password reset', sql: `
CREATE TABLE IF NOT EXISTS email_challenges(email TEXT PRIMARY KEY, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, payload TEXT, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_email_challenges_exp ON email_challenges(expires);
` }
];
function migrate() {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied TEXT DEFAULT CURRENT_TIMESTAMP)');
  const cur = one('SELECT COALESCE(MAX(version),0) v FROM schema_version').v, last = MIGRATIONS[MIGRATIONS.length - 1].v;
  if (cur > last) { console.error(`Схема базы (версия ${cur}) новее, чем поддерживает это приложение (версия ${last}). Запуск остановлен, чтобы не повредить данные: обновите приложение.`); process.exit(1) }
  const todo = MIGRATIONS.filter(m => m.v > cur);
  if (!todo.length) return;
  // база с данными (в том числе созданная до появления schema_version) — сначала копия
  if (one("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='users'")) {
    const f = path.join(BK, `pre-migrate-v${cur}-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.bak`);
    if (!fs.existsSync(f)) db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`);
    console.log('Копия базы перед миграцией: ' + path.basename(f));
  }
  for (const m of todo) { tx(() => { db.exec(m.sql); run('INSERT INTO schema_version(version,name) VALUES(?,?)', m.v, m.name) }); console.log(`Миграция ${m.v}: ${m.name}`) }
}
migrate();

// ---------- валидация ----------
const str = (v, min, max, n) => { if (typeof v !== 'string') bad(`${n}: нужна строка`); v = v.trim(); if (v.length < min || v.length > max) bad(`${n}: длина ${min}–${max}`); return v };
const int = (v, min, max, n) => { if (!Number.isInteger(v) || v < min || v > max) bad(`${n}: целое число ${min}–${max}`); return v };
const date = (v, n) => { if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(v) || isNaN(Date.parse(v))) bad(`${n}: формат ГГГГ-ММ-ДД`); return v };
const email = v => { v = str(v, 5, 120, 'Email').toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) bad('Email: неверный формат'); return v };
const pw = v => { if (typeof v !== 'string' || v.length < 8 || v.length > 100) bad('Пароль: 8–100 символов'); return v };
const url = (v, n, opt) => { if (!v && opt) return null; try { const u = new URL(v); if (!/^https?:$/.test(u.protocol)) throw 0; return u.href.slice(0, 300) } catch { bad(`${n}: нужна ссылка http(s)`) } };
const hkFields = b => { const s = date(b.starts, 'Начало'), e = date(b.ends, 'Конец'); if (e < s) bad('Конец раньше начала'); return [str(b.title, 3, 100, 'Название'), b.descr ? str(b.descr, 0, 2000, 'Описание') : '', b.cat ? str(b.cat, 0, 50, 'Категория') : '', s, e, int(b.prize ?? 0, 0, 1e7, 'Приз')] };

// ---------- безопасная загрузка файлов ----------
const MAGIC = { pdf: [0x25, 0x50, 0x44, 0x46], png: [0x89, 0x50, 0x4e, 0x47], jpg: [0xff, 0xd8, 0xff], zip: [0x50, 0x4b, 3, 4] };
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', zip: 'application/zip' };
function saveFile(f) {
  if (f == null) return null;
  const name = str(f.name, 1, 100, 'Имя файла'), ext = ((/\.([A-Za-z0-9]+)$/.exec(name) || [])[1] || '').toLowerCase().replace('jpeg', 'jpg');
  need(MAGIC[ext], 400, 'Разрешены файлы: pdf, png, jpg, zip');
  if (typeof f.data !== 'string') bad('Файл: нет данных');
  const buf = Buffer.from(f.data, 'base64');
  need(buf.length > 0 && buf.length <= 2 * 1024 * 1024, 400, 'Размер файла: до 2 МБ');
  need(MAGIC[ext].every((x, i) => buf[i] === x), 400, 'Содержимое не соответствует типу файла');
  const id = crypto.randomBytes(16).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UP, id), buf, { flag: 'wx' });
  return [id, name.replace(/[^\w.\- ]/g, '_')];
}

// ---------- доступ ----------
const pub = u => ({ id: u.id, name: u.name, email: u.email, role: u.role });
const ROLES = ['user', 'organizer', 'judge', 'mentor', 'admin'];
function auth(req) {
  const m = /(?:^|; )hh=([a-f0-9]{64})/.exec(req.headers.cookie || ''); if (!m) return null;
  const u = one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.uid WHERE s.tok=? AND s.exp>?', sha(m[1]), Date.now());
  return u && !u.banned ? u : null;
}
const login = c => need(c.u, 401, 'Нужен вход');
const adm = c => need(c.u?.role === 'admin', c.u ? 403 : 401, 'Только администратор');
const getH = id => one('SELECT * FROM hackathons WHERE id=?', id) || bad404('Хакатон не найден');
const bad404 = m => { throw new E(404, m) };
const owns = (u, h) => u.role === 'admin' || (u.role === 'organizer' && h.org === u.id);
const isJudge = (u, hid) => u.role === 'judge' && !!one('SELECT 1 x FROM judges WHERE hid=? AND uid=?', hid, u.id);
const today = () => new Date().toISOString().slice(0, 10);
const stage = h => today() < h.starts ? 'soon' : today() > h.ends ? 'done' : 'active';
const lb = hid => q(`SELECT t.name team,p.title,COUNT(s.judge) judges,ROUND(AVG(s.idea+s.tech+s.design+s.pitch),2) total FROM projects p JOIN teams t ON t.id=p.team LEFT JOIN scores s ON s.project=p.id WHERE t.hid=? GROUP BY p.id ORDER BY judges>0 DESC,total DESC,t.name`, hid).map((r, i) => ({ rank: i + 1, ...r }));
const sess = (c, uid) => { const t = crypto.randomBytes(32).toString('hex'); run('INSERT INTO sessions VALUES(?,?,?)', sha(t), uid, Date.now() + 6048e5); c.ck = `hh=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${SECURE ? '; Secure' : ''}` };

// ---------- маршруты ----------

async function sendEmail(to, subject, html) {
  need(RESEND_API_KEY && EMAIL_FROM, 503, 'Отправка почты не настроена. Добавьте RESEND_API_KEY и EMAIL_FROM в переменные хостинга.');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: `${EMAIL_FROM_NAME} <${EMAIL_FROM}>`, to: [to], subject, html })
  });
  const data = await response.json().catch(() => ({}));
  need(response.ok, 502, data.message || 'Почтовый сервис не смог отправить письмо');
}
const emailCode = () => String(crypto.randomInt(100000, 1000000));
const codeHash = (email, purpose, code) => sha(`${email}|${purpose}|${code}|${env('EMAIL_CODE_SECRET', ADMIN_PASSWORD || 'set-a-long-random-secret')}`);
async function deliverCode(email, purpose, payload) {
  const code = emailCode(), expires = Date.now() + EMAIL_CODE_TTL_MIN * 60000;
  run(`INSERT INTO email_challenges(email,purpose,code_hash,payload,expires,attempts,created) VALUES(?,?,?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET purpose=excluded.purpose,code_hash=excluded.code_hash,payload=excluded.payload,expires=excluded.expires,attempts=0,created=excluded.created`,
    email, purpose, codeHash(email, purpose, code), payload ? JSON.stringify(payload) : null, expires, Date.now());
  try {
    await sendEmail(email, purpose === 'verify' ? 'Подтверждение Email — Hackathon Hub' : 'Сброс пароля — Hackathon Hub',
      `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:28px;background:#101323;color:#f4f5ff;border-radius:16px"><h1 style="color:#9c8cff">HACKATHON HUB</h1><h2>${purpose === 'verify' ? 'Подтвердите Email' : 'Сброс пароля'}</h2><p>Ваш код подтверждения:</p><div style="font-size:32px;font-weight:bold;letter-spacing:8px;padding:18px;background:#20243a;border-radius:10px;text-align:center">${code}</div><p>Код действует ${EMAIL_CODE_TTL_MIN} минут. Если вы не запрашивали это письмо, просто проигнорируйте его.</p></div>`);
  } catch (e) { run('DELETE FROM email_challenges WHERE email=?', email); throw e; }
}
function checkEmailCode(email, purpose, code) {
  const row = one('SELECT * FROM email_challenges WHERE email=? AND purpose=?', email, purpose);
  need(row && row.expires > Date.now(), 400, 'Код истёк. Запросите новый.');
  need(row.attempts < 5, 429, 'Слишком много попыток. Запросите новый код.');
  if (row.code_hash !== codeHash(email, purpose, String(code || ''))) {
    run('UPDATE email_challenges SET attempts=attempts+1 WHERE email=?', email);
    need(false, 400, 'Неверный код подтверждения');
  }
  return row;
}

const routes = []; const R = (m, p, f) => routes.push([m, new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>\\d+)') + '$'), f]);


R('POST', '/api/auth/register/request', async c => {
  limit('email-reg'+c.ip, 5, 15*60000);
  const name=str(c.b.name,2,60,'Имя'), em=email(c.b.email), password=pw(c.b.password);
  need(!one('SELECT 1 x FROM users WHERE email=?',em),409,'Этот email уже зарегистрирован');
  await deliverCode(em,'verify',{name,password:hp(password)});
  return {ok:1,message:'Код отправлен на email'};
});
R('POST', '/api/auth/register/verify', c => {
  const em=email(c.b.email), row=checkEmailCode(em,'verify',c.b.code), data=JSON.parse(row.payload||'{}');
  need(!one('SELECT 1 x FROM users WHERE email=?',em),409,'Этот email уже зарегистрирован');
  const id=Number(run('INSERT INTO users(email,name,pass,role) VALUES(?,?,?,?)',em,data.name,data.password,em===ADMIN_EMAIL?'admin':'user').lastInsertRowid);
  run('DELETE FROM email_challenges WHERE email=?',em); sess(c,id); c.st=201; return pub(one('SELECT * FROM users WHERE id=?',id));
});
R('POST', '/api/auth/register/resend', async c => {
  limit('email-resend'+c.ip,5,15*60000);
  const em=email(c.b.email), row=one('SELECT * FROM email_challenges WHERE email=? AND purpose=?',em,'verify');
  need(row && row.payload,404,'Регистрация не найдена или срок истёк');
  await deliverCode(em,'verify',JSON.parse(row.payload)); return {ok:1};
});
R('POST', '/api/auth/password/request', async c => {
  limit('email-reset'+c.ip,5,15*60000);
  const em=email(c.b.email), u=one('SELECT id FROM users WHERE email=?',em);
  // Avoid account enumeration: same public response whether account exists or not.
  if(u) await deliverCode(em,'reset',{});
  return {ok:1,message:'Если аккаунт существует, письмо отправлено'};
});
R('POST', '/api/auth/password/confirm', c => {
  const em=email(c.b.email), row=checkEmailCode(em,'reset',c.b.code), password=pw(c.b.password);
  need(one('SELECT id FROM users WHERE email=?',em),404,'Аккаунт не найден');
  run('UPDATE users SET pass=? WHERE email=?',hp(password),em);
  run('DELETE FROM sessions WHERE uid=(SELECT id FROM users WHERE email=?)',em);
  run('DELETE FROM email_challenges WHERE email=?',em); return {ok:1};
});

R('POST', '/api/register', c => {
  limit('reg' + c.ip, 10, 6e4);
  const name = str(c.b.name, 2, 60, 'Имя'), em = email(c.b.email), p = pw(c.b.password);
  need(!one('SELECT 1 x FROM users WHERE email=?', em), 409, 'Этот email уже зарегистрирован');
  const id = tx(() => Number(run('INSERT INTO users(email,name,pass,role) VALUES(?,?,?,?)', em, name, hp(p), em === ADMIN_EMAIL ? 'admin' : 'user').lastInsertRowid));
  sess(c, id); c.st = 201; return pub(one('SELECT * FROM users WHERE id=?', id));
});
R('POST', '/api/login', c => {
  const em = email(c.b.email); limit('login' + c.ip + em, 8, 3e5);
  const u = one('SELECT * FROM users WHERE email=?', em);
  need(u && typeof c.b.password === 'string' && cp(c.b.password, u.pass), 401, 'Неверный email или пароль');
  need(!u.banned, 403, 'Аккаунт заблокирован'); sess(c, u.id); return pub(u);
});
R('POST', '/api/logout', c => { const m = /hh=([a-f0-9]{64})/.exec(c.req.headers.cookie || ''); if (m) run('DELETE FROM sessions WHERE tok=?', sha(m[1])); c.ck = `hh=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${SECURE ? '; Secure' : ''}`; return { ok: 1 } });
R('GET', '/api/me', c => {
  login(c); const teams = q('SELECT t.id,t.name,t.hid,t.lead=? AS leader FROM members m JOIN teams t ON t.id=m.team WHERE m.uid=?', c.u.id, c.u.id);
  return { ...pub(c.u), teams, roles: [c.u.role, ...(teams.some(t => t.leader) ? ['team_leader'] : [])] };
});

R('GET', '/api/hackathons', c => q('SELECT h.*,(SELECT COUNT(*) FROM regs WHERE hid=h.id) participants,(SELECT COUNT(*) FROM teams WHERE hid=h.id) teams FROM hackathons h ORDER BY starts').map(h => ({ ...h, stage: stage(h) })));
R('GET', '/api/hackathons/:id', c => {
  const h = getH(c.p.id), o = { ...h, stage: stage(h), leaderboard: lb(h.id), teams: q('SELECT t.id,t.name,(SELECT COUNT(*) FROM members WHERE team=t.id) members FROM teams t WHERE hid=?', h.id) };
  if (c.u) { o.registered = !!one('SELECT 1 x FROM regs WHERE hid=? AND uid=?', h.id, c.u.id); if (owns(c.u, h)) o.judges = q('SELECT u.id,u.name,u.email FROM judges j JOIN users u ON u.id=j.uid WHERE j.hid=?', h.id) }
  return o;
});
R('POST', '/api/hackathons', c => { login(c); need(['organizer', 'admin'].includes(c.u.role), 403, 'Создавать хакатоны могут организаторы'); const f = hkFields(c.b); c.st = 201; return { id: Number(run('INSERT INTO hackathons(title,descr,cat,starts,ends,prize,org) VALUES(?,?,?,?,?,?,?)', ...f, c.u.id).lastInsertRowid) } });
R('PUT', '/api/hackathons/:id', c => { login(c); const h = getH(c.p.id); need(owns(c.u, h), 403, 'Это не ваш хакатон'); run('UPDATE hackathons SET title=?,descr=?,cat=?,starts=?,ends=?,prize=? WHERE id=?', ...hkFields(c.b), h.id); return { ok: 1 } });
R('DELETE', '/api/hackathons/:id', c => { login(c); const h = getH(c.p.id); need(owns(c.u, h), 403, 'Это не ваш хакатон'); run('DELETE FROM hackathons WHERE id=?', h.id); log('info', `hackathon ${h.id} deleted by ${c.u.id}`); return { ok: 1 } });
R('POST', '/api/hackathons/:id/judges', c => {
  login(c); const h = getH(c.p.id); need(owns(c.u, h), 403, 'Это не ваш хакатон');
  const j = one('SELECT * FROM users WHERE email=?', email(c.b.email)); need(j, 404, 'Пользователь не найден');
  need(j.role === 'judge', 400, 'У пользователя нет роли Judge (её выдаёт администратор)');
  need(!one('SELECT 1 x FROM regs WHERE hid=? AND uid=?', h.id, j.id), 400, 'Участник не может быть судьёй');
  need(!one('SELECT 1 x FROM judges WHERE hid=? AND uid=?', h.id, j.id), 409, 'Судья уже назначен');
  run('INSERT INTO judges VALUES(?,?)', h.id, j.id); c.st = 201; return { ok: 1 };
});
R('POST', '/api/hackathons/:id/register', c => {
  login(c); const h = getH(c.p.id); need(stage(h) !== 'done', 400, 'Хакатон завершён');
  need(!isJudge(c.u, h.id) && !owns(c.u, h), 400, 'Судья и организатор не могут участвовать');
  need(!one('SELECT 1 x FROM regs WHERE hid=? AND uid=?', h.id, c.u.id), 409, 'Вы уже зарегистрированы');
  run('INSERT INTO regs VALUES(?,?)', h.id, c.u.id); c.st = 201; return { ok: 1 };
});
R('POST', '/api/hackathons/:id/teams', c => {
  login(c); const h = getH(c.p.id); need(stage(h) !== 'done', 400, 'Хакатон завершён');
  need(one('SELECT 1 x FROM regs WHERE hid=? AND uid=?', h.id, c.u.id), 400, 'Сначала зарегистрируйтесь на хакатон');
  need(!one('SELECT 1 x FROM members WHERE hid=? AND uid=?', h.id, c.u.id), 409, 'Вы уже состоите в команде');
  const name = str(c.b.name, 2, 40, 'Название команды');
  need(!one('SELECT 1 x FROM teams WHERE hid=? AND name=?', h.id, name), 409, 'Команда с таким названием уже есть');
  const id = tx(() => { const t = Number(run('INSERT INTO teams(hid,name,lead) VALUES(?,?,?)', h.id, name, c.u.id).lastInsertRowid); run('INSERT INTO members VALUES(?,?,?)', h.id, t, c.u.id); return t });
  c.st = 201; return { id, name };
});
R('POST', '/api/teams/:id/invite', c => {
  login(c); const t = one('SELECT * FROM teams WHERE id=?', c.p.id); need(t, 404, 'Команда не найдена');
  need(t.lead === c.u.id, 403, 'Приглашать может только лидер команды');
  const tu = one('SELECT id FROM users WHERE email=?', email(c.b.email)); need(tu, 404, 'Пользователь не найден');
  need(one('SELECT 1 x FROM regs WHERE hid=? AND uid=?', t.hid, tu.id), 400, 'Пользователь не зарегистрирован на этот хакатон');
  need(!one('SELECT 1 x FROM members WHERE hid=? AND uid=?', t.hid, tu.id), 409, 'Пользователь уже в команде');
  need(one('SELECT COUNT(*) n FROM members WHERE team=?', t.id).n < 5, 400, 'В команде максимум 5 человек');
  need(!one('SELECT 1 x FROM invites WHERE team=? AND uid=?', t.id, tu.id), 409, 'Приглашение уже отправлено');
  run('INSERT INTO invites(team,uid) VALUES(?,?)', t.id, tu.id); c.st = 201; return { ok: 1 };
});
R('GET', '/api/invites', c => { login(c); return q("SELECT i.id,t.name team,h.title hackathon FROM invites i JOIN teams t ON t.id=i.team JOIN hackathons h ON h.id=t.hid WHERE i.uid=? AND i.st='pending'", c.u.id) });
const invOf = c => { login(c); const i = one('SELECT i.*,t.hid FROM invites i JOIN teams t ON t.id=i.team WHERE i.id=?', c.p.id); need(i && i.uid === c.u.id, 404, 'Приглашение не найдено'); need(i.st === 'pending', 409, 'Приглашение уже обработано'); return i };
R('POST', '/api/invites/:id/accept', c => {
  const i = invOf(c); need(one('SELECT COUNT(*) n FROM members WHERE team=?', i.team).n < 5, 400, 'Команда заполнена');
  need(!one('SELECT 1 x FROM members WHERE hid=? AND uid=?', i.hid, c.u.id), 409, 'Вы уже состоите в команде на этом хакатоне');
  tx(() => { run('INSERT INTO members VALUES(?,?,?)', i.hid, i.team, c.u.id); run("UPDATE invites SET st='accepted' WHERE id=?", i.id) }); return { ok: 1 };
});
R('POST', '/api/invites/:id/decline', c => { const i = invOf(c); run("UPDATE invites SET st='declined' WHERE id=?", i.id); return { ok: 1 } });

R('PUT', '/api/teams/:id/project', c => {
  login(c); const t = one('SELECT * FROM teams WHERE id=?', c.p.id); need(t, 404, 'Команда не найдена');
  need(one('SELECT 1 x FROM members WHERE team=? AND uid=?', t.id, c.u.id), 403, 'Вы не состоите в этой команде');
  need(stage(getH(t.hid)) !== 'done', 400, 'Приём проектов закрыт');
  const title = str(c.b.title, 3, 100, 'Название'), repo = url(c.b.repo, 'GitHub'), demo = url(c.b.demo, 'Демо', true);
  const f = saveFile(c.b.file), old = one('SELECT file FROM projects WHERE team=?', t.id);
  // повторная отправка обновляет тот же проект, а не создаёт дубль (UNIQUE по команде)
  run('INSERT INTO projects(team,title,repo,demo,file,fname) VALUES(?,?,?,?,?,?) ON CONFLICT(team) DO UPDATE SET title=excluded.title,repo=excluded.repo,demo=excluded.demo,file=COALESCE(excluded.file,file),fname=COALESCE(excluded.fname,fname),updated=CURRENT_TIMESTAMP', t.id, title, repo, demo, f?.[0] ?? null, f?.[1] ?? null);
  if (f && old?.file) fs.rm(path.join(UP, old.file), () => { });
  return one('SELECT id,title,repo,demo,fname,updated FROM projects WHERE team=?', t.id);
});
R('GET', '/api/files/(?<name>[a-f0-9]{32}\\.[a-z]+)', c => {
  login(c); const p = one('SELECT p.fname,t.hid,t.id tid FROM projects p JOIN teams t ON t.id=p.team WHERE p.file=?', c.p.name); need(p, 404, 'Файл не найден');
  const h = getH(p.hid); need(owns(c.u, h) || isJudge(c.u, h.id) || one('SELECT 1 x FROM members WHERE team=? AND uid=?', p.tid, c.u.id), 403, 'Нет доступа к файлу');
  return { raw: fs.readFileSync(path.join(UP, c.p.name)), type: MIME[c.p.name.split('.')[1]], name: p.fname };
});
R('GET', '/api/hackathons/:id/projects', c => {
  login(c); const h = getH(c.p.id); need(owns(c.u, h) || isJudge(c.u, h.id), 403, 'Нет доступа');
  return q('SELECT p.id,t.name team,p.title,p.repo,p.demo,p.fname,p.file,s.idea,s.tech,s.design,s.pitch FROM projects p JOIN teams t ON t.id=p.team LEFT JOIN scores s ON s.project=p.id AND s.judge=? WHERE t.hid=?', c.u.id, h.id);
});
R('POST', '/api/projects/:id/score', c => {
  login(c); const p = one('SELECT p.id,t.hid FROM projects p JOIN teams t ON t.id=p.team WHERE p.id=?', c.p.id); need(p, 404, 'Проект не найден');
  need(isJudge(c.u, p.hid), 403, 'Вы не судья этого хакатона');
  const v = ['idea', 'tech', 'design', 'pitch'].map(k => int(c.b[k], 0, 10, k));
  run('INSERT INTO scores VALUES(?,?,?,?,?,?) ON CONFLICT(project,judge) DO UPDATE SET idea=excluded.idea,tech=excluded.tech,design=excluded.design,pitch=excluded.pitch', p.id, c.u.id, ...v); return { ok: 1 };
});
R('GET', '/api/hackathons/:id/leaderboard', c => lb(getH(c.p.id).id));

// ---------- Commit 2–4: campus, collaboration, demo day and analytics API ----------
const memberOf = (team, uid) => !!one('SELECT 1 x FROM members WHERE team=? AND uid=?', team, uid);
const teamRow = id => one('SELECT * FROM teams WHERE id=?', id) || bad404('Команда не найдена');
const canManageTeam = (u, t) => { need(memberOf(t.id, u.id), 403, 'Доступ только участникам команды'); };
const jsonArray = (v, label) => { need(Array.isArray(v), 400, `${label}: ожидается список`); return JSON.stringify(v.map(x => str(String(x), 1, 60, label)).slice(0, 30)); };
const csvCell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
R('GET','/api/students',c=>{
  login(c); const u=new URL(c.req.url,'http://local'), skill=u.searchParams.get('skill')||'',lang=u.searchParams.get('language')||'',spec=u.searchParams.get('specialization')||'',uni=u.searchParams.get('university')||'',fac=u.searchParams.get('faculty')||'',exp=u.searchParams.get('experience')||'';
  return q(`SELECT u.id,u.name,p.university,p.faculty,p.specialization,p.skills,p.languages,p.github,p.portfolio,p.bio,p.avatar,
    (SELECT COUNT(*) FROM members m JOIN teams t ON t.id=m.team WHERE m.uid=u.id) competitions
    FROM users u LEFT JOIN profiles p ON p.uid=u.id WHERE u.banned=0 AND u.id<>? AND (?='' OR p.skills LIKE '%'||?||'%') AND (?='' OR p.languages LIKE '%'||?||'%') AND (?='' OR p.specialization LIKE '%'||?||'%') AND (?='' OR p.university LIKE '%'||?||'%') AND (?='' OR p.faculty LIKE '%'||?||'%') AND (?='' OR EXISTS(SELECT 1 FROM members m WHERE m.uid=u.id)) ORDER BY u.name LIMIT 100`,c.u.id,skill,skill,lang,lang,spec,spec,uni,uni,fac,fac,exp);
});
R('GET','/api/profiles/me',c=>{login(c);return one('SELECT * FROM profiles WHERE uid=?',c.u.id)||{uid:c.u.id,university:'',faculty:'',specialization:'',skills:'[]',languages:'[]',bio:''}});
R('PUT','/api/profiles/me',c=>{login(c);const b=c.b;const vals=[str(b.university||'',0,120,'Университет'),str(b.faculty||'',0,120,'Факультет'),str(b.specialization||'',0,120,'Специализация'),jsonArray(b.skills||[],'Навыки'),jsonArray(b.languages||[],'Языки'),b.github?url(b.github,'GitHub',true):null,b.portfolio?url(b.portfolio,'Портфолио',true):null,str(b.bio||'',0,1000,'О себе'),b.avatar?str(b.avatar,0,500000,'Аватар'):null];run(`INSERT INTO profiles(uid,university,faculty,specialization,skills,languages,github,portfolio,bio,avatar) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET university=excluded.university,faculty=excluded.faculty,specialization=excluded.specialization,skills=excluded.skills,languages=excluded.languages,github=excluded.github,portfolio=excluded.portfolio,bio=excluded.bio,avatar=excluded.avatar`,c.u.id,...vals);return {ok:1}});
R('GET','/api/profiles/:id',c=>{login(c);const p=one('SELECT u.id,u.name,p.* FROM users u LEFT JOIN profiles p ON p.uid=u.id WHERE u.id=? AND u.banned=0',c.p.id);need(p,404,'Профиль не найден');p.competitions=q('SELECT h.title,t.name team,h.starts,h.ends FROM members m JOIN teams t ON t.id=m.team JOIN hackathons h ON h.id=t.hid WHERE m.uid=? ORDER BY h.starts DESC',p.id);p.achievements=q(`SELECT n.name nomination,t.name team,h.title hackathon FROM nomination_winners w JOIN nominations n ON n.id=w.nomination JOIN teams t ON t.id=w.team JOIN hackathons h ON h.id=n.hid JOIN members m ON m.team=t.id WHERE m.uid=?`,p.id);return p});
R('POST','/api/teams/:id/recruitment',c=>{login(c);const t=teamRow(c.p.id);need(t.lead===c.u.id,403,'Только лидер команды может публиковать набор');const descr=str(c.b.description,10,1500,'Описание'),specialties=jsonArray(c.b.specialties||[],'Специальности'),slots=int(c.b.slots,1,4,'Свободные места');run(`INSERT INTO team_posts(team,descr,specialties,slots,open) VALUES(?,?,?,?,1) ON CONFLICT(team) DO UPDATE SET descr=excluded.descr,specialties=excluded.specialties,slots=excluded.slots,open=1`,t.id,descr,specialties,slots);return {ok:1}});
R('GET','/api/team-recruitment',c=>{login(c);return q(`SELECT p.*,t.name team,t.hid,h.title hackathon,u.name leader FROM team_posts p JOIN teams t ON t.id=p.team JOIN hackathons h ON h.id=t.hid JOIN users u ON u.id=t.lead WHERE p.open=1 ORDER BY p.created DESC`)});
R('POST','/api/team-recruitment/:id/apply',c=>{login(c);const p=one('SELECT p.*,t.hid FROM team_posts p JOIN teams t ON t.id=p.team WHERE p.id=? AND p.open=1',c.p.id);need(p,404,'Набор закрыт');need(!memberOf(p.team,c.u.id),409,'Вы уже в этой команде');run('INSERT INTO team_apps(post,uid,message) VALUES(?,?,?)',p.id,c.u.id,str(c.b.message||'',0,500,'Сообщение'));c.st=201;return {ok:1}});
R('GET','/api/teams/:id/applications',c=>{login(c);const t=teamRow(c.p.id);need(t.lead===c.u.id,403,'Только лидер команды');return q(`SELECT a.*,u.name,u.email FROM team_apps a JOIN team_posts p ON p.id=a.post JOIN users u ON u.id=a.uid WHERE p.team=? ORDER BY a.created DESC`,t.id)});
R('POST','/api/team-applications/:id/decision',c=>{login(c);const a=one('SELECT a.*,p.team,p.slots,p.open,t.hid FROM team_apps a JOIN team_posts p ON p.id=a.post JOIN teams t ON t.id=p.team WHERE a.id=?',c.p.id);need(a,404,'Заявка не найдена');const t=teamRow(a.team);need(t.lead===c.u.id,403,'Только лидер команды');need(a.status==='pending',409,'Заявка уже обработана');need(['accepted','rejected'].includes(c.b.status),400,'Неверное решение');if(c.b.status==='accepted'){need(a.open&&a.slots>0,400,'Набор закрыт или свободных мест нет');need(one('SELECT COUNT(*) n FROM members WHERE team=?',t.id).n<5,400,'Команда заполнена');need(!one('SELECT 1 x FROM members WHERE hid=? AND uid=?',a.hid,a.uid),409,'Участник уже состоит в команде');tx(()=>{run('INSERT INTO members(hid,team,uid) VALUES(?,?,?)',a.hid,t.id,a.uid);run("UPDATE team_apps SET status='accepted' WHERE id=?",a.id);run('UPDATE team_posts SET slots=MAX(0,slots-1) WHERE id=?',(a.post))})}else run("UPDATE team_apps SET status='rejected' WHERE id=?",a.id);return {ok:1}});
R('POST','/api/teams/:id/recruitment/close',c=>{login(c);const t=teamRow(c.p.id);need(t.lead===c.u.id,403,'Только лидер команды');run('UPDATE team_posts SET open=0 WHERE team=?',t.id);return {ok:1}});
R('PUT','/api/mentors/me',c=>{login(c);need(['mentor','admin'].includes(c.u.role),403,'Роль Mentor должна быть назначена администратором');const spec=str(c.b.specialization,2,150,'Специализация'),experience=str(c.b.experience,2,1500,'Опыт'),bio=str(c.b.bio,10,1500,'Описание');const available=jsonArray(c.b.available||[],'Доступные консультации');run(`INSERT INTO mentor_profiles(uid,specialization,experience,bio,available) VALUES(?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET specialization=excluded.specialization,experience=excluded.experience,bio=excluded.bio,available=excluded.available`,c.u.id,spec,experience,bio,available);return {ok:1}});
R('GET','/api/mentors',c=>{login(c);return q(`SELECT u.id,u.name,u.email,m.specialization,m.experience,m.bio,m.available FROM mentor_profiles m JOIN users u ON u.id=m.uid WHERE u.banned=0 ORDER BY u.name`)});
R('POST','/api/mentors/:id/consultations',c=>{login(c);const m=one('SELECT uid FROM mentor_profiles WHERE uid=?',c.p.id);need(m,404,'Наставник не найден');const t=one('SELECT * FROM teams WHERE id=?',int(c.b.team,1,1e9,'Команда'));need(t,404,'Команда не найдена');canManageTeam(c.u,t);const starts=str(c.b.starts,10,40,'Время консультации');need(!isNaN(Date.parse(starts))&&Date.parse(starts)>Date.now(),400,'Дата должна быть в будущем');const topic=str(c.b.topic,3,300,'Тема');const av=JSON.parse(one('SELECT available FROM mentor_profiles WHERE uid=?',m.uid).available||'[]');need(!av.length||av.includes(new Date(starts).toISOString()),400,'Это время не входит в доступные консультации наставника');const id=Number(run("INSERT INTO consultations(mentor,team,starts,topic) VALUES(?,?,?,?)",m.uid,t.id,new Date(starts).toISOString(),topic).lastInsertRowid);c.st=201;return {id}});
R('GET','/api/consultations',c=>{login(c);return q(`SELECT c.*,t.name team,u.name mentor FROM consultations c JOIN teams t ON t.id=c.team JOIN users u ON u.id=c.mentor WHERE c.mentor=? OR EXISTS(SELECT 1 FROM members m WHERE m.team=c.team AND m.uid=?) ORDER BY c.starts DESC`,c.u.id,c.u.id)});
R('POST','/api/consultations/:id/cancel',c=>{login(c);const x=one('SELECT * FROM consultations WHERE id=?',c.p.id);need(x,404,'Запись не найдена');need(x.mentor===c.u.id||memberOf(x.team,c.u.id),403,'Нет доступа');need(x.status==='booked',409,'Запись уже закрыта');run("UPDATE consultations SET status='cancelled' WHERE id=?",x.id);return {ok:1}});
R('POST','/api/consultations/:id/review',c=>{login(c);const x=one('SELECT * FROM consultations WHERE id=?',c.p.id);need(x&&memberOf(x.team,c.u.id),403,'Отзыв может оставить участник команды');need(x.status==='booked'&&Date.parse(x.starts)<Date.now(),400,'Отзыв доступен после встречи');run('UPDATE consultations SET review=?,feedback=?,status=? WHERE id=?',int(c.b.rating,1,5,'Оценка'),str(c.b.feedback,3,1000,'Отзыв'),'completed',x.id);return {ok:1}});
R('GET','/api/teams/:id/tasks',c=>{login(c);const t=teamRow(c.p.id);canManageTeam(c.u,t);return q(`SELECT t.*,u.name assignee_name FROM tasks t LEFT JOIN users u ON u.id=t.assignee WHERE t.team=? ORDER BY t.due`,t.id)});
R('POST','/api/teams/:id/tasks',c=>{login(c);const t=teamRow(c.p.id);canManageTeam(c.u,t);const title=str(c.b.title,2,150,'Задача'),descr=str(c.b.description||'',0,2000,'Описание'),assignee=c.b.assignee==null?null:int(c.b.assignee,1,1e9,'Ответственный');if(assignee)need(memberOf(t.id,assignee),400,'Ответственный должен быть участником команды');const due=c.b.due?str(c.b.due,10,40,'Срок'):null;if(due)need(!isNaN(Date.parse(due)),400,'Неверный срок');const id=Number(run('INSERT INTO tasks(team,title,descr,assignee,due,created_by) VALUES(?,?,?,?,?,?)',t.id,title,descr,assignee,due,c.u.id).lastInsertRowid);c.st=201;return {id}});
R('PUT','/api/tasks/:id',c=>{login(c);const x=one('SELECT * FROM tasks WHERE id=?',c.p.id);need(x,404,'Задача не найдена');canManageTeam(c.u,teamRow(x.team));const status=c.b.status??x.status;need(['todo','doing','done'].includes(status),400,'Неверный статус');const assignee=c.b.assignee===undefined?x.assignee:c.b.assignee;if(assignee!==null)need(memberOf(x.team,int(assignee,1,1e9,'Ответственный')),400,'Ответственный не состоит в команде');run('UPDATE tasks SET status=?,assignee=?,due=? WHERE id=?',status,assignee,c.b.due??x.due,x.id);return {ok:1}});
R('POST','/api/tasks/:id/comments',c=>{login(c);const x=one('SELECT * FROM tasks WHERE id=?',c.p.id);need(x,404,'Задача не найдена');canManageTeam(c.u,teamRow(x.team));run('INSERT INTO task_comments(task,uid,body) VALUES(?,?,?)',x.id,c.u.id,str(c.b.body,1,1500,'Комментарий'));c.st=201;return {ok:1}});
R('GET','/api/tasks/:id/comments',c=>{login(c);const x=one('SELECT * FROM tasks WHERE id=?',c.p.id);need(x,404,'Задача не найдена');canManageTeam(c.u,teamRow(x.team));return q('SELECT c.*,u.name FROM task_comments c JOIN users u ON u.id=c.uid WHERE c.task=? ORDER BY c.created',x.id)});
R('GET','/api/teams/:id/messages',c=>{login(c);const t=teamRow(c.p.id);canManageTeam(c.u,t);return q('SELECT m.*,u.name FROM team_messages m JOIN users u ON u.id=m.uid WHERE m.team=? ORDER BY m.id DESC LIMIT 100',t.id).reverse()});
R('POST','/api/teams/:id/messages',c=>{login(c);const t=teamRow(c.p.id);canManageTeam(c.u,t);run('INSERT INTO team_messages(team,uid,body) VALUES(?,?,?)',t.id,c.u.id,str(c.b.body,1,2000,'Сообщение'));c.st=201;return {ok:1}});
// Demo Day and expanded project showcase
R('GET','/api/projects/:id/showcase',c=>{const p=one(`SELECT p.*,t.name team,t.hid,d.logo,d.description,d.technologies,d.video,d.presentation FROM projects p JOIN teams t ON t.id=p.team LEFT JOIN project_details d ON d.project=p.id WHERE p.id=?`,c.p.id);need(p,404,'Проект не найден');p.members=q('SELECT u.id,u.name,pr.specialization FROM members m JOIN users u ON u.id=m.uid LEFT JOIN profiles pr ON pr.uid=u.id WHERE m.team=(SELECT team FROM projects WHERE id=?)',p.id);return p});
R('PUT','/api/teams/:id/project-details',c=>{login(c);const t=teamRow(c.p.id);canManageTeam(c.u,t);const p=one('SELECT id FROM projects WHERE team=?',t.id);need(p,404,'Сначала отправьте проект');const v=[c.b.logo?url(c.b.logo,'Логотип',true):null,str(c.b.description||'',0,3000,'Описание'),jsonArray(c.b.technologies||[],'Технологии'),c.b.video?url(c.b.video,'Видео',true):null,c.b.presentation?url(c.b.presentation,'Презентация',true):null];run(`INSERT INTO project_details(project,logo,description,technologies,video,presentation) VALUES(?,?,?,?,?,?) ON CONFLICT(project) DO UPDATE SET logo=excluded.logo,description=excluded.description,technologies=excluded.technologies,video=excluded.video,presentation=excluded.presentation`,p.id,...v);return {ok:1}});
R('POST','/api/hackathons/:id/demo-slots',c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h),403,'Только организатор');const team=int(c.b.team,1,1e9,'Команда'),t=teamRow(team);need(t.hid===h.id,400,'Команда из другого соревнования');const starts=str(c.b.starts,10,40,'Время');need(!isNaN(Date.parse(starts)),400,'Неверное время');const judge=c.b.judge==null?null:int(c.b.judge,1,1e9,'Судья');if(judge){const ju=one('SELECT * FROM users WHERE id=?',judge);need(ju&&isJudge(ju,h.id),400,'Судья не назначен на соревнование')}const duration=int(c.b.duration??15,5,120,'Длительность'),room=str(c.b.room||'',0,100,'Место');const id=Number(run(`INSERT INTO demo_slots(hid,team,judge,starts,duration,room,created_by) VALUES(?,?,?,?,?,?,?) ON CONFLICT(hid,team) DO UPDATE SET judge=excluded.judge,starts=excluded.starts,duration=excluded.duration,room=excluded.room`,h.id,t.id,judge,new Date(starts).toISOString(),duration,room,c.u.id).lastInsertRowid);c.st=201;return {id}});
R('GET','/api/hackathons/:id/demo-slots',c=>{const h=getH(c.p.id);return q(`SELECT d.id,d.team,d.judge,d.starts,d.duration,d.room,t.name team_name,u.name judge_name FROM demo_slots d JOIN teams t ON t.id=d.team LEFT JOIN users u ON u.id=d.judge WHERE d.hid=? AND (d.published=1 OR ?=1) ORDER BY d.starts`,h.id,c.u&&owns(c.u,h)?1:0)});
R('PUT','/api/demo-slots/:id/publish',c=>{login(c);const d=one('SELECT * FROM demo_slots WHERE id=?',c.p.id);need(d,404,'Слот не найден');need(owns(c.u,getH(d.hid)),403,'Только организатор');run('UPDATE demo_slots SET published=? WHERE id=?',c.b.published?1:0,d.id);return {ok:1}});
R('POST','/api/projects/:id/judging',c=>{login(c);const p=one('SELECT p.id,t.hid FROM projects p JOIN teams t ON t.id=p.team WHERE p.id=?',c.p.id);need(p,404,'Проект не найден');need(isJudge(c.u,p.hid),403,'Вы не назначены судьёй');const vals=['innovation','execution','design','pitch'].map(k=>int(c.b[k],0,10,k));const comment=str(c.b.comment||'',0,2000,'Комментарий');need(!one('SELECT 1 x FROM judging WHERE project=? AND judge=?',p.id,c.u.id),409,'Вы уже выставили оценку этому проекту');run(`INSERT INTO judging(project,judge,innovation,execution,design,pitch,comment) VALUES(?,?,?,?,?,?,?)`,p.id,c.u.id,...vals,comment);return {ok:1}});
R('GET','/api/hackathons/:id/judging',c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h)||isJudge(c.u,h.id),403,'Нет доступа');const hidden=one('SELECT hidden FROM judging_settings WHERE hid=?',h.id);return q(`SELECT p.id project,p.title,t.name team,j.judge,j.innovation,j.execution,j.design,j.pitch,j.comment,j.status,j.updated FROM projects p JOIN teams t ON t.id=p.team LEFT JOIN judging j ON j.project=p.id WHERE t.hid=? AND (?=0 OR j.judge=?) ORDER BY p.id`,h.id,hidden?.hidden&&isJudge(c.u,h.id)?1:0,c.u.id)});
R('PUT','/api/hackathons/:id/judging-hidden',c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h),403,'Только организатор');run('INSERT INTO judging_settings(hid,hidden) VALUES(?,?) ON CONFLICT(hid) DO UPDATE SET hidden=excluded.hidden',h.id,c.b.hidden?1:0);return {ok:1}});
R('POST','/api/projects/:id/score-review',c=>{login(c);const p=one('SELECT p.id,t.hid FROM projects p JOIN teams t ON t.id=p.team WHERE p.id=?',c.p.id);need(p,404,'Проект не найден');const h=getH(p.hid);need(owns(c.u,h),403,'Только организатор');const j=int(c.b.judge,1,1e9,'Судья'),old=one('SELECT * FROM judging WHERE project=? AND judge=?',p.id,j);need(old,404,'Оценка не найдена');const reason=str(c.b.reason,5,1000,'Причина пересмотра');const vals=['innovation','execution','design','pitch'].map(k=>int(c.b[k],0,10,k));tx(()=>{run('INSERT INTO score_reviews(project,judge,organizer,reason,old_score,new_score) VALUES(?,?,?,?,?,?)',p.id,j,c.u.id,reason,JSON.stringify(old),JSON.stringify(vals));run('UPDATE judging SET innovation=?,execution=?,design=?,pitch=?,status=\'reviewed\',updated=CURRENT_TIMESTAMP WHERE project=? AND judge=?',...vals,p.id,j)});return {ok:1}});
R('GET','/api/hackathons/:id/score-reviews',c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h),403,'Только организатор');return q(`SELECT r.*,u.name judge_name,a.name organizer_name,p.title project FROM score_reviews r JOIN users u ON u.id=r.judge JOIN users a ON a.id=r.organizer JOIN projects p ON p.id=r.project JOIN teams t ON t.id=p.team WHERE t.hid=? ORDER BY r.created DESC`,h.id)});
R('POST','/api/hackathons/:id/nominations',c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h),403,'Только организатор');const name=str(c.b.name,2,100,'Номинация');const id=Number(run('INSERT INTO nominations(hid,name,descr) VALUES(?,?,?)',h.id,name,str(c.b.description||'',0,500,'Описание')).lastInsertRowid);c.st=201;return {id}});
R('POST','/api/nominations/:id/winner',c=>{login(c);const n=one('SELECT * FROM nominations WHERE id=?',c.p.id);need(n,404,'Номинация не найдена');need(owns(c.u,getH(n.hid)),403,'Только организатор');const t=teamRow(int(c.b.team,1,1e9,'Команда'));need(t.hid===n.hid,400,'Команда из другого соревнования');run('INSERT INTO nomination_winners(nomination,team) VALUES(?,?)',n.id,t.id);return {ok:1}});
R('GET','/api/hackathons/:id/winners',c=>{const h=getH(c.p.id);return q(`SELECT n.name nomination,t.id team_id,t.name team,p.title project FROM nomination_winners w JOIN nominations n ON n.id=w.nomination JOIN teams t ON t.id=w.team LEFT JOIN projects p ON p.team=t.id WHERE n.hid=? ORDER BY n.id`,h.id)});
R('POST','/api/certificates',c=>{login(c);const h=getH(int(c.b.hackathon,1,1e9,'Хакатон'));need(owns(c.u,h),403,'Только организатор');const kind=str(c.b.kind,3,30,'Тип сертификата');need(['Participant','Finalist','Winner','Judge','Mentor'].includes(kind),400,'Неверный тип');const uid=int(c.b.user,1,1e9,'Участник');need(one('SELECT 1 x FROM users WHERE id=?',uid),404,'Пользователь не найден');const serial='HH-'+crypto.randomBytes(9).toString('hex').toUpperCase();const id=Number(run('INSERT INTO certificates(uid,hid,kind,serial) VALUES(?,?,?,?)',uid,h.id,kind,serial).lastInsertRowid);c.st=201;return {id,serial,verify:`/api/certificates/verify/${serial}`}});
routes.push(['GET', /^\/api\/certificates\/verify\/(?<serial>HH-[A-F0-9]{18})$/, c=>{const x=one(`SELECT c.serial,c.kind,c.created,u.name participant,h.title hackathon,h.starts,h.ends FROM certificates c JOIN users u ON u.id=c.uid JOIN hackathons h ON h.id=c.hid WHERE c.serial=?`,c.p.serial);need(x,404,'Сертификат не найден');return {valid:true,...x}}]);
routes.push(['GET', /^\/api\/certificates\/(?<serial>HH-[A-F0-9]{18})\/pdf$/, async c=>{login(c);const x=one(`SELECT c.serial,c.kind,c.uid,c.hid,u.name participant,h.title hackathon FROM certificates c JOIN users u ON u.id=c.uid JOIN hackathons h ON h.id=c.hid WHERE c.serial=?`,c.p.serial);need(x,404,'Сертификат не найден');need(x.uid===c.u.id||owns(c.u,getH(x.hid)),403,'Нет доступа');try{const PDFDocument=require('pdfkit'),QRCode=require('qrcode');const doc=new PDFDocument({size:'A4',margin:55}),chunks=[];const unicodeFont=['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf','/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf'].find(f=>fs.existsSync(f));if(unicodeFont)doc.font(unicodeFont);doc.on('data',d=>chunks.push(d));const done=new Promise((resolve,reject)=>{doc.on('end',()=>resolve(Buffer.concat(chunks)));doc.on('error',reject)});doc.fontSize(28).text('HACKATHON HUB',{align:'center'}).moveDown(1);doc.fontSize(18).text('CERTIFICATE OF RECOGNITION',{align:'center'}).moveDown(2);doc.fontSize(14).text('This certificate is proudly presented to',{align:'center'}).moveDown();doc.fontSize(25).text(x.participant,{align:'center'}).moveDown();doc.fontSize(15).text(x.kind,{align:'center'}).moveDown();doc.fontSize(13).text(`For participation in ${x.hackathon}`,{align:'center'}).moveDown();doc.fontSize(10).text(`Certificate ID: ${x.serial}`,{align:'center'});const verify=`${env('PUBLIC_URL','')}/api/certificates/verify/${x.serial}`;const qr=await QRCode.toBuffer(verify,{type:'png',width:140,margin:1});doc.image(qr,228,610,{width:140});doc.fontSize(9).text('Scan to verify certificate',{align:'center'});doc.end();return {raw:await done,type:'application/pdf',name:`certificate-${x.serial}.pdf`}}catch(e){throw new E(503,'PDF/QR-модуль недоступен. Выполните npm install.')}}]);
R('GET','/api/analytics/university',c=>{login(c);need(['admin','organizer'].includes(c.u.role),403,'Нет доступа');return one(`SELECT (SELECT COUNT(*) FROM hackathons) competitions,(SELECT COUNT(*) FROM regs) participants,(SELECT COUNT(*) FROM teams) teams,(SELECT COUNT(*) FROM projects) projects,(SELECT COUNT(*) FROM nomination_winners) winners,(SELECT COUNT(DISTINCT uid) FROM regs) active_students`)});
R('GET','/api/analytics/hackathons/:id',c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h),403,'Нет доступа');return {...one(`SELECT (SELECT COUNT(*) FROM regs WHERE hid=?) registrations,(SELECT COUNT(*) FROM teams WHERE hid=?) teams,(SELECT COUNT(*) FROM projects p JOIN teams t ON t.id=p.team WHERE t.hid=?) projects,(SELECT COUNT(*) FROM judging j JOIN projects p ON p.id=j.project JOIN teams t ON t.id=p.team WHERE t.hid=?) completed_scores`,h.id,h.id,h.id,h.id),nominations:q('SELECT n.name,COUNT(w.team) winners FROM nominations n LEFT JOIN nomination_winners w ON w.nomination=n.id WHERE n.hid=? GROUP BY n.id',h.id),scores:q(`SELECT t.name team,ROUND(AVG(j.innovation+j.execution+j.design+j.pitch),2) average FROM judging j JOIN projects p ON p.id=j.project JOIN teams t ON t.id=p.team WHERE t.hid=? GROUP BY t.id`,h.id)}});
R('GET','/api/analytics/export/:id',async c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h),403,'Нет доступа');const rows=q(`SELECT t.name team,p.title project,u.name participant,j.innovation,j.execution,j.design,j.pitch FROM teams t LEFT JOIN projects p ON p.team=t.id LEFT JOIN members m ON m.team=t.id LEFT JOIN users u ON u.id=m.uid LEFT JOIN judging j ON j.project=p.id WHERE t.hid=? ORDER BY t.name,u.name`,h.id);const kind=new URL(c.req.url,'http://local').searchParams.get('format')||'csv';if(kind==='csv'){const csv=['team,project,participant,innovation,execution,design,pitch',...rows.map(r=>[r.team,r.project,r.participant,r.innovation,r.execution,r.design,r.pitch].map(csvCell).join(','))].join('\r\n');return {raw:Buffer.from('\uFEFF'+csv),type:'text/csv; charset=utf-8',name:`hackathon-${h.id}-report.csv`}}try{if(kind==='pdf'){const PDFDocument=require('pdfkit'),doc=new PDFDocument({margin:40}),chunks=[];doc.on('data',d=>chunks.push(d));const done=new Promise((resolve,reject)=>{doc.on('end',()=>resolve(Buffer.concat(chunks)));doc.on('error',reject)});doc.fontSize(20).text(`Hackathon report: ${h.title}`).moveDown();doc.fontSize(9);rows.forEach(r=>doc.text(`${r.team} | ${r.project||'-'} | ${r.participant||'-'} | ${[r.innovation,r.execution,r.design,r.pitch].join('/')}`));doc.end();return {raw:await done,type:'application/pdf',name:`hackathon-${h.id}-report.pdf`}}if(kind==='xlsx'){const ExcelJS=require('exceljs'),wb=new ExcelJS.Workbook(),ws=wb.addWorksheet('Results');ws.addRow(['Team','Project','Participant','Innovation','Execution','Design','Pitch']);rows.forEach(r=>ws.addRow([r.team,r.project,r.participant,r.innovation,r.execution,r.design,r.pitch]));return {raw:Buffer.from(await wb.xlsx.writeBuffer()),type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',name:`hackathon-${h.id}-report.xlsx`}}throw new E(400,'Формат: csv, pdf или xlsx')}catch(e){if(e.c)throw e;throw new E(503,'Модуль экспорта недоступен. Выполните npm install.')}});
R('POST','/api/announcements',c=>{login(c);need(['admin','organizer'].includes(c.u.role),403,'Нет доступа');const scope=c.b.scope||'university';need(['university','hackathon'].includes(scope),400,'Неверная область');const hid=c.b.hackathon?int(c.b.hackathon,1,1e9,'Хакатон'):null;if(scope==='hackathon'){need(hid,400,'Укажите соревнование');need(owns(c.u,getH(hid)),403,'Нет доступа')}const id=Number(run('INSERT INTO announcements(author,scope,hid,title,body,pinned) VALUES(?,?,?,?,?,?)',c.u.id,scope,hid,str(c.b.title,3,150,'Заголовок'),str(c.b.body,3,3000,'Текст'),c.b.pinned?1:0).lastInsertRowid);c.st=201;return {id}});
R('GET','/api/announcements',c=>q(`SELECT a.*,u.name author_name FROM announcements a JOIN users u ON u.id=a.author ORDER BY a.pinned DESC,a.created DESC LIMIT 100`));
R('DELETE','/api/announcements/:id',c=>{login(c);const a=one('SELECT * FROM announcements WHERE id=?',c.p.id);need(a,404,'Публикация не найдена');need(a.author===c.u.id||c.u.role==='admin',403,'Нет доступа');run('DELETE FROM announcements WHERE id=?',a.id);return {ok:1}});
R('POST','/api/hackathons/:id/archive',c=>{login(c);const h=getH(c.p.id);need(owns(c.u,h),403,'Только организатор');need(stage(h)==='done',400,'Соревнование ещё не завершено');run('INSERT INTO event_archive(hid,archived_by) VALUES(?,?) ON CONFLICT(hid) DO NOTHING',h.id,c.u.id);return {ok:1}});
R('GET','/api/archive',c=>q(`SELECT h.id,h.title,h.starts,h.ends,(SELECT COUNT(*) FROM regs r WHERE r.hid=h.id) participants FROM event_archive a JOIN hackathons h ON h.id=a.hid ORDER BY h.ends DESC`));
R('GET','/api/archive/:id',c=>{const h=getH(c.p.id);need(one('SELECT 1 x FROM event_archive WHERE hid=?',h.id),404,'Соревнование не в архиве');return {...h,winners:lb(h.id),nominationWinners:q(`SELECT n.name,t.name team FROM nomination_winners w JOIN nominations n ON n.id=w.nomination JOIN teams t ON t.id=w.team WHERE n.hid=?`,h.id),projects:q(`SELECT p.title,p.repo,p.demo,t.name team FROM projects p JOIN teams t ON t.id=p.team WHERE t.hid=?`,h.id)}});

// ---------- администрирование ----------
function backup() {
  const p = path.join(BK, 'hh-' + new Date().toISOString().replace(/\D/g, '').slice(0, 14) + '.db');
  if (!fs.existsSync(p)) { db.exec(`VACUUM INTO '${p.replace(/'/g, "''")}'`); fs.cpSync(UP, p + '-uploads', { recursive: true }) }
  fs.readdirSync(BK).filter(f => f.endsWith('.db')).sort().slice(0, -BACKUP_KEEP).forEach(f => { fs.rmSync(path.join(BK, f)); fs.rmSync(path.join(BK, f + '-uploads'), { recursive: true, force: true }) });
  return path.basename(p);
}
R('GET', '/api/admin/users', c => { adm(c); return q('SELECT id,email,name,role,banned,created FROM users ORDER BY id') });
R('PUT', '/api/admin/users/:id', c => {
  adm(c); const t = one('SELECT * FROM users WHERE id=?', c.p.id); need(t, 404, 'Пользователь не найден');
  const role = c.b.role ?? t.role, banned = c.b.banned === undefined ? t.banned : c.b.banned ? 1 : 0;
  need(ROLES.includes(role), 400, 'Неизвестная роль'); need(t.id !== c.u.id || (role === 'admin' && !banned), 400, 'Нельзя лишить прав самого себя');
  run('UPDATE users SET role=?,banned=? WHERE id=?', role, banned, t.id); if (banned) run('DELETE FROM sessions WHERE uid=?', t.id);
  log('info', `admin ${c.u.id}: user ${t.id} role=${role} banned=${banned}`); return { ok: 1 };
});
R('GET', '/api/admin/logs', c => { adm(c); return q('SELECT * FROM logs ORDER BY id DESC LIMIT 200') });
R('GET', '/api/admin/stats', c => { adm(c); return one('SELECT (SELECT COUNT(*) FROM users) users,(SELECT COUNT(*) FROM hackathons) hackathons,(SELECT COUNT(*) FROM teams) teams,(SELECT COUNT(*) FROM projects) projects,(SELECT COUNT(*) FROM scores) scores') });
R('GET', '/api/admin/backups', c => { adm(c); return fs.readdirSync(BK).filter(f => f.endsWith('.db')).sort().reverse() });
R('POST', '/api/admin/backup', c => { adm(c); const f = backup(); log('info', `backup ${f} by ${c.u.id}`); c.st = 201; return { file: f } });

// ---------- первоначальная настройка администратора ----------
const fatal = m => { console.error('Ошибка конфигурации: ' + m); process.exit(1) };
function setupAdmin() {
  if (ADMIN_PASSWORD && !ADMIN_EMAIL) fatal('ADMIN_PASSWORD задан без ADMIN_EMAIL');
  if (ADMIN_EMAIL) {
    if (ADMIN_EMAIL.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ADMIN_EMAIL)) fatal('ADMIN_EMAIL: неверный формат');
    if (ADMIN_NAME.length < 2 || ADMIN_NAME.length > 60) fatal('ADMIN_NAME: длина 2–60');
    if (ADMIN_PASSWORD && (ADMIN_PASSWORD.length < 8 || ADMIN_PASSWORD.length > 100)) fatal('ADMIN_PASSWORD: 8–100 символов');
    const u = one('SELECT * FROM users WHERE email=?', ADMIN_EMAIL);
    if (!u && ADMIN_PASSWORD) { run('INSERT INTO users(email,name,pass,role) VALUES(?,?,?,?)', ADMIN_EMAIL, ADMIN_NAME, hp(ADMIN_PASSWORD), 'admin'); log('info', `admin ${ADMIN_EMAIL} created from environment`); console.log('Создан администратор ' + ADMIN_EMAIL) }
    else if (u && u.role !== 'admin') { run("UPDATE users SET role='admin' WHERE id=?", u.id); log('info', `user ${u.id} (${u.email}) promoted to admin from environment`); console.log('Пользователь ' + ADMIN_EMAIL + ' назначен администратором') }
  }
  if (!one("SELECT 1 x FROM users WHERE role='admin' AND banned=0")) console.warn('Внимание: в базе нет администратора. Задайте ADMIN_EMAIL (и при желании ADMIN_PASSWORD), см. README.');
}
setupAdmin();

// ---------- HTTP ----------
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'" };
const send = (res, st, body, h = {}) => { const raw = Buffer.isBuffer(body) || typeof body === 'string'; res.writeHead(st, { ...SEC, 'Content-Type': raw ? h.type : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...h.hd }); res.end(raw ? body : JSON.stringify(body)) };
const readBody = req => new Promise((ok, no) => {
  let n = 0, big = false; const a = [];
  req.on('data', d => { n += d.length; if (n > 3.5e6) big = true; else a.push(d) });
  req.on('end', () => { if (big) return no(new E(413, 'Слишком большой запрос')); if (!a.length) return ok({}); try { const j = JSON.parse(Buffer.concat(a)); ok(j && typeof j === 'object' && !Array.isArray(j) ? j : {}) } catch { no(new E(400, 'Неверный JSON')) } });
  req.on('error', no);
});
const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress, mut = !['GET', 'HEAD'].includes(req.method);
    if (!pathname.startsWith('/api/')) { need(!mut, 405, 'Метод не поддерживается'); const f = indexFile(); need(f, 500, 'Не найден index.html'); return send(res, 200, fs.readFileSync(f), { type: 'text/html; charset=utf-8' }) }
    limit('ip' + ip, 300, 6e4);
    if (mut) { need(req.headers['x-hh'] === '1', 403, 'Нет заголовка защиты от CSRF'); if (req.headers.origin) need(new URL(req.headers.origin).host === req.headers.host, 403, 'Чужой origin') }
    const m = routes.find(r => r[0] === req.method && r[1].test(pathname)); need(m, 404, 'Не найдено');
    const p = Object.fromEntries(Object.entries(m[1].exec(pathname).groups || {}).map(([k, v]) => [k, /^\d+$/.test(v) ? +v : v]));
    const c = { req, ip, p, u: auth(req), b: mut ? await readBody(req) : {} };
    const out = await m[2](c);
    if (out?.raw) return send(res, 200, out.raw, { type: out.type, hd: { 'Content-Disposition': `attachment; filename="${out.name}"` } });
    send(res, c.st || 200, out, { hd: c.ck ? { 'Set-Cookie': c.ck } : {} });
  } catch (e) {
    let st = e.c || 500, msg = e.message;
    if (!e.c) { if (/UNIQUE/.test(msg)) { st = 409; msg = 'Такая запись уже существует (повторная отправка?)' } else if (/constraint/i.test(msg)) { st = 400; msg = 'Нарушение целостности данных' } else msg = 'Внутренняя ошибка сервера' }
    if (st >= 500) log('error', `${req.method} ${req.url} ${e.stack || e}`); else if (st === 403 || st === 429) log('warn', `${st} ${req.method} ${req.url} ip=${req.socket.remoteAddress}`);
    send(res, st, { error: msg });
  }
});
const onUp = () => { console.log('Hackathon Hub: http://' + (HOST || 'localhost') + ':' + PORT); try { backup() } catch (e) { log('error', 'backup: ' + e) } setInterval(() => { try { backup() } catch (e) { log('error', 'backup: ' + e) } }, BACKUP_EVERY_H * 36e5) };
server.on('error', e => { console.error('Не удалось запустить сервер: ' + e.message); process.exit(1) });
HOST ? server.listen(PORT, HOST, onUp) : server.listen(PORT, onUp);
process.on('uncaughtException', e => log('error', 'uncaught ' + (e.stack || e)));
process.on('unhandledRejection', e => log('error', 'unhandled ' + (e?.stack || e)));
const stop = () => { server.close(); try { db.close() } catch { } process.exit(0) };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
