'use strict';
// Hackathon Hub — backend. Node >= 22.13, без внешних зависимостей. Запуск: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const ROOT = __dirname, DATA = process.env.DATA || path.join(ROOT, 'data'), PORT = +process.env.PORT || 3000;
const UP = path.join(DATA, 'uploads'), BK = path.join(DATA, 'backups'), LOG = path.join(DATA, 'errors.log');
[UP, BK].forEach(d => fs.mkdirSync(d, { recursive: true }));
const db = new DatabaseSync(path.join(DATA, 'hh.db'));
db.exec(`PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,email TEXT UNIQUE NOT NULL,name TEXT NOT NULL,pass TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'user',banned INTEGER NOT NULL DEFAULT 0,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(tok TEXT PRIMARY KEY,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hackathons(id INTEGER PRIMARY KEY,title TEXT NOT NULL,descr TEXT,cat TEXT,starts TEXT NOT NULL,ends TEXT NOT NULL,prize INTEGER DEFAULT 0,org INTEGER NOT NULL REFERENCES users(id),created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS judges(hid INTEGER REFERENCES hackathons(id) ON DELETE CASCADE,uid INTEGER REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(hid,uid));
CREATE TABLE IF NOT EXISTS regs(hid INTEGER REFERENCES hackathons(id) ON DELETE CASCADE,uid INTEGER REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(hid,uid));
CREATE TABLE IF NOT EXISTS teams(id INTEGER PRIMARY KEY,hid INTEGER NOT NULL REFERENCES hackathons(id) ON DELETE CASCADE,name TEXT NOT NULL,lead INTEGER NOT NULL REFERENCES users(id),UNIQUE(hid,name));
CREATE TABLE IF NOT EXISTS members(hid INTEGER NOT NULL,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,UNIQUE(hid,uid));
CREATE TABLE IF NOT EXISTS invites(id INTEGER PRIMARY KEY,team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,st TEXT NOT NULL DEFAULT 'pending',UNIQUE(team,uid));
CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY,team INTEGER UNIQUE NOT NULL REFERENCES teams(id) ON DELETE CASCADE,title TEXT NOT NULL,repo TEXT NOT NULL,demo TEXT,file TEXT,fname TEXT,updated TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS scores(project INTEGER REFERENCES projects(id) ON DELETE CASCADE,judge INTEGER REFERENCES users(id) ON DELETE CASCADE,idea INTEGER NOT NULL,tech INTEGER NOT NULL,design INTEGER NOT NULL,pitch INTEGER NOT NULL,PRIMARY KEY(project,judge));
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY,ts TEXT DEFAULT CURRENT_TIMESTAMP,lvl TEXT,msg TEXT);`);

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
const ROLES = ['user', 'organizer', 'judge', 'admin'];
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
const sess = (c, uid) => { const t = crypto.randomBytes(32).toString('hex'); run('INSERT INTO sessions VALUES(?,?,?)', sha(t), uid, Date.now() + 6048e5); c.ck = `hh=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${process.env.SECURE ? '; Secure' : ''}` };

// ---------- маршруты ----------
const routes = []; const R = (m, p, f) => routes.push([m, new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>\\d+)') + '$'), f]);

R('POST', '/api/register', c => {
  limit('reg' + c.ip, 10, 6e4);
  const name = str(c.b.name, 2, 60, 'Имя'), em = email(c.b.email), p = pw(c.b.password);
  need(!one('SELECT 1 x FROM users WHERE email=?', em), 409, 'Этот email уже зарегистрирован');
  const id = tx(() => Number(run('INSERT INTO users(email,name,pass,role) VALUES(?,?,?,?)', em, name, hp(p), one('SELECT 1 x FROM users') ? 'user' : 'admin').lastInsertRowid));
  sess(c, id); c.st = 201; return pub(one('SELECT * FROM users WHERE id=?', id));
});
R('POST', '/api/login', c => {
  const em = email(c.b.email); limit('login' + c.ip + em, 8, 3e5);
  const u = one('SELECT * FROM users WHERE email=?', em);
  need(u && typeof c.b.password === 'string' && cp(c.b.password, u.pass), 401, 'Неверный email или пароль');
  need(!u.banned, 403, 'Аккаунт заблокирован'); sess(c, u.id); return pub(u);
});
R('POST', '/api/logout', c => { const m = /hh=([a-f0-9]{64})/.exec(c.req.headers.cookie || ''); if (m) run('DELETE FROM sessions WHERE tok=?', sha(m[1])); c.ck = 'hh=; HttpOnly; Path=/; Max-Age=0'; return { ok: 1 } });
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

// ---------- администрирование ----------
function backup() {
  const p = path.join(BK, 'hh-' + new Date().toISOString().replace(/\D/g, '').slice(0, 14) + '.db');
  if (!fs.existsSync(p)) { db.exec(`VACUUM INTO '${p.replace(/'/g, "''")}'`); fs.cpSync(UP, p + '-uploads', { recursive: true }) }
  fs.readdirSync(BK).filter(f => f.endsWith('.db')).sort().slice(0, -10).forEach(f => { fs.rmSync(path.join(BK, f)); fs.rmSync(path.join(BK, f + '-uploads'), { recursive: true, force: true }) });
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

// ---------- HTTP ----------
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'" };
const send = (res, st, body, h = {}) => { const raw = Buffer.isBuffer(body) || typeof body === 'string'; res.writeHead(st, { ...SEC, 'Content-Type': raw ? h.type : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...h.hd }); res.end(raw ? body : JSON.stringify(body)) };
const readBody = req => new Promise((ok, no) => {
  let n = 0, big = false; const a = [];
  req.on('data', d => { n += d.length; if (n > 3.5e6) big = true; else a.push(d) });
  req.on('end', () => { if (big) return no(new E(413, 'Слишком большой запрос')); if (!a.length) return ok({}); try { const j = JSON.parse(Buffer.concat(a)); ok(j && typeof j === 'object' && !Array.isArray(j) ? j : {}) } catch { no(new E(400, 'Неверный JSON')) } });
  req.on('error', no);
});
http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress, mut = !['GET', 'HEAD'].includes(req.method);
    if (!pathname.startsWith('/api/')) { need(!mut, 405, 'Метод не поддерживается'); return send(res, 200, fs.readFileSync(path.join(ROOT, 'public', 'index.html')), { type: 'text/html; charset=utf-8' }) }
    limit('ip' + ip, 300, 6e4);
    if (mut) { need(req.headers['x-hh'] === '1', 403, 'Нет заголовка защиты от CSRF'); if (req.headers.origin) need(new URL(req.headers.origin).host === req.headers.host, 403, 'Чужой origin') }
    const m = routes.find(r => r[0] === req.method && r[1].test(pathname)); need(m, 404, 'Не найдено');
    const p = Object.fromEntries(Object.entries(m[1].exec(pathname).groups || {}).map(([k, v]) => [k, /^\d+$/.test(v) ? +v : v]));
    const c = { req, ip, p, u: auth(req), b: mut ? await readBody(req) : {} };
    const out = m[2](c);
    if (out?.raw) return send(res, 200, out.raw, { type: out.type, hd: { 'Content-Disposition': `attachment; filename="${out.name}"` } });
    send(res, c.st || 200, out, { hd: c.ck ? { 'Set-Cookie': c.ck } : {} });
  } catch (e) {
    let st = e.c || 500, msg = e.message;
    if (!e.c) { if (/UNIQUE/.test(msg)) { st = 409; msg = 'Такая запись уже существует (повторная отправка?)' } else if (/constraint/i.test(msg)) { st = 400; msg = 'Нарушение целостности данных' } else msg = 'Внутренняя ошибка сервера' }
    if (st >= 500) log('error', `${req.method} ${req.url} ${e.stack || e}`); else if (st === 403 || st === 429) log('warn', `${st} ${req.method} ${req.url} ip=${req.socket.remoteAddress}`);
    send(res, st, { error: msg });
  }
}).listen(PORT, () => { console.log('Hackathon Hub: http://localhost:' + PORT); try { backup() } catch (e) { log('error', 'backup: ' + e) } setInterval(() => { try { backup() } catch (e) { log('error', 'backup: ' + e) } }, 216e5) });
process.on('uncaughtException', e => log('error', 'uncaught ' + (e.stack || e)));
process.on('unhandledRejection', e => log('error', 'unhandled ' + (e?.stack || e)));
