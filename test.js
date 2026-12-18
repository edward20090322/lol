'use strict';
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const port = 3999, base = `http://127.0.0.1:${port}`, DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-'));
const procs = [], tmps = [], mk = pre => { const d = fs.mkdtempSync(path.join(os.tmpdir(), pre)); tmps.push(d); return d };
const ENV = (p, data, extra = {}) => ({ ...process.env, PORT: p, DATA: data, HOST: '127.0.0.1', ADMIN_EMAIL: '', ADMIN_PASSWORD: '', ADMIN_NAME: '', SECURE: '', ...extra });
const srv = spawn('node', ['--no-warnings', path.join(__dirname, 'server.js')], { env: ENV(port, DATA, { ADMIN_EMAIL: 'admin@t.io' }), stdio: 'inherit' });
const client = () => { let ck = ''; return async (m, p, b, h = {}) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', 'x-hh': '1', cookie: ck, ...h }, body: b ? JSON.stringify(b) : undefined }); const s = r.headers.get('set-cookie'); if (s) ck = s.split(';')[0]; const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = t } return [r.status, j] } };
let ok = 0; const is = async (name, p, st) => { const [s, j] = await p; assert.strictEqual(s, st, `${name}: ждали ${st}, получили ${s} ${JSON.stringify(j)}`); ok++; console.log('✓', name); return j };
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(50)]).toString('base64');
(async () => {
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/'); break } catch { await new Promise(r => setTimeout(r, 100)) } }
  const [A, O, J, a, b, c] = [1, 2, 3, 4, 5, 6].map(client), pw = 'Passw0rd!';
  const reg = (cl, n, extra = {}) => cl('POST', '/api/register', { name: n, email: n.toLowerCase() + '@t.io', password: pw, ...extra });
  const adm = await is('регистрация ADMIN_EMAIL = Administrator', reg(A, 'Admin'), 201); assert.strictEqual(adm.role, 'admin');
  const org = await is('регистрация Org', reg(O, 'Org', { role: 'admin' }), 201); assert.strictEqual(org.role, 'user', 'mass assignment');
  const jd = await is('регистрация Judge', reg(J, 'Judge'), 201);
  await is('регистрация Alice', reg(a, 'Alice'), 201); const bob = await is('регистрация Bob', reg(b, 'Bob'), 201); await is('регистрация Carol', reg(c, 'Carol'), 201);
  await is('повторный email', reg(c, 'Carol'), 409);
  await is('слабый пароль', c('POST', '/api/register', { name: 'Xx', email: 'x@t.io', password: '123' }), 400);
  await is('вход неверный пароль', c('POST', '/api/login', { email: 'carol@t.io', password: 'nope-nope' }), 401);
  await is('вход', c('POST', '/api/login', { email: 'carol@t.io', password: pw }), 200);
  await is('/me без входа', client()('GET', '/api/me'), 401);
  await is('CSRF: без заголовка', client()('POST', '/api/login', { email: 'carol@t.io', password: pw }, { 'x-hh': '0' }), 403);
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const H = { title: 'Test Hack', descr: 'd', cat: 'Web', starts: day(-1), ends: day(365), prize: 1000 };
  await is('создать хакатон без входа', client()('POST', '/api/hackathons', H), 401);
  await is('создать хакатон как User', a('POST', '/api/hackathons', H), 403);
  const orgId = (await is('список пользователей (admin)', A('GET', '/api/admin/users'), 200)).find(u => u.name === 'Org').id, judgeId = jd.id;
  await is('User не может менять роли', a('PUT', `/api/admin/users/${orgId}`, { role: 'admin' }), 403);
  await is('admin: Org → organizer', A('PUT', `/api/admin/users/${orgId}`, { role: 'organizer' }), 200);
  await is('admin: Judge → judge', A('PUT', `/api/admin/users/${judgeId}`, { role: 'judge' }), 200);
  await is('невалидный хакатон (даты)', O('POST', '/api/hackathons', { ...H, ends: '2020-01-01' }), 400);
  const h = await is('создание хакатона (Organizer)', O('POST', '/api/hackathons', H), 201), hid = h.id;
  await is('назначить судью', O('POST', `/api/hackathons/${hid}/judges`, { email: 'judge@t.io' }), 201);
  await is('судья без роли Judge', O('POST', `/api/hackathons/${hid}/judges`, { email: 'bob@t.io' }), 400);
  await is('чужой организатор не правит', a('PUT', `/api/hackathons/${hid}`, H), 403);
  await is('регистрация Alice на хакатон', a('POST', `/api/hackathons/${hid}/register`, {}), 201);
  await is('повторная регистрация', a('POST', `/api/hackathons/${hid}/register`, {}), 409);
  await is('регистрация Bob на хакатон', b('POST', `/api/hackathons/${hid}/register`, {}), 201);
  await is('судья не может участвовать', J('POST', `/api/hackathons/${hid}/register`, {}), 400);
  await is('команда без регистрации', c('POST', `/api/hackathons/${hid}/teams`, { name: 'Zed' }), 400);
  const t = await is('создание команды', a('POST', `/api/hackathons/${hid}/teams`, { name: 'Alpha' }), 201);
  await is('вторая команда у того же', a('POST', `/api/hackathons/${hid}/teams`, { name: 'Beta' }), 409);
  assert.ok((await a('GET', '/api/me'))[1].roles.includes('team_leader')); ok++; console.log('✓ роль Team Leader в /me');
  await is('Bob не лидер → не приглашает', b('POST', `/api/teams/${t.id}/invite`, { email: 'carol@t.io' }), 403);
  await is('приглашение не зарегистрированного', a('POST', `/api/teams/${t.id}/invite`, { email: 'carol@t.io' }), 400);
  await is('приглашение Bob', a('POST', `/api/teams/${t.id}/invite`, { email: 'bob@t.io' }), 201);
  await is('дубль приглашения', a('POST', `/api/teams/${t.id}/invite`, { email: 'bob@t.io' }), 409);
  const inv = await is('Bob видит приглашение', b('GET', '/api/invites'), 200); assert.strictEqual(inv.length, 1);
  await is('чужое приглашение нельзя принять', a('POST', `/api/invites/${inv[0].id}/accept`, {}), 404);
  await is('Bob принимает', b('POST', `/api/invites/${inv[0].id}/accept`, {}), 200);
  await is('повторное принятие', b('POST', `/api/invites/${inv[0].id}/accept`, {}), 409);
  const P = { title: 'Super App', repo: 'https://github.com/a/b', demo: 'https://demo.io' };
  await is('проект: javascript:-ссылка', b('PUT', `/api/teams/${t.id}/project`, { ...P, repo: 'javascript:alert(1)' }), 400);
  await is('проект: .exe', b('PUT', `/api/teams/${t.id}/project`, { ...P, file: { name: 'a.exe', data: PDF } }), 400);
  await is('проект: pdf-подделка', b('PUT', `/api/teams/${t.id}/project`, { ...P, file: { name: 'a.pdf', data: Buffer.from('MZ not a pdf').toString('base64') } }), 400);
  await is('проект: не из команды', c('PUT', `/api/teams/${t.id}/project`, P), 403);
  const p1 = await is('отправка проекта (с PDF)', b('PUT', `/api/teams/${t.id}/project`, { ...P, file: { name: 'презентация.pdf', data: PDF } }), 200);
  const p2 = await is('повторная отправка = обновление', a('PUT', `/api/teams/${t.id}/project`, { ...P, title: 'Super App v2' }), 200); assert.strictEqual(p1.id, p2.id);
  const list = await is('судья видит проекты', J('GET', `/api/hackathons/${hid}/projects`), 200); assert.strictEqual(list.length, 1);
  await is('участник не видит список для жюри', a('GET', `/api/hackathons/${hid}/projects`), 403);
  await is('скачивание файла: судья', J('GET', `/api/files/${list[0].file}`), 200);
  await is('скачивание файла: Carol запрещено', c('GET', `/api/files/${list[0].file}`), 403);
  await is('скачивание файла: аноним', client()('GET', `/api/files/${list[0].file}`), 401);
  await is('оценка: участник не судья', a('POST', `/api/projects/${p1.id}/score`, { idea: 10, tech: 10, design: 10, pitch: 10 }), 403);
  await is('оценка: администратор не судья', A('POST', `/api/projects/${p1.id}/score`, { idea: 1, tech: 1, design: 1, pitch: 1 }), 403);
  await is('оценка вне 0–10', J('POST', `/api/projects/${p1.id}/score`, { idea: 11, tech: 5, design: 5, pitch: 5 }), 400);
  await is('оценка судьи', J('POST', `/api/projects/${p1.id}/score`, { idea: 8, tech: 7, design: 9, pitch: 6 }), 200);
  await is('изменение оценки (без дубля)', J('POST', `/api/projects/${p1.id}/score`, { idea: 8, tech: 7, design: 9, pitch: 6 }), 200);
  const board = await is('таблица лидеров (публичная)', client()('GET', `/api/hackathons/${hid}/leaderboard`), 200);
  assert.deepStrictEqual([board[0].rank, board[0].total, board[0].judges], [1, 30, 1]); ok++; console.log('✓ подсчёт баллов: 8+7+9+6 = 30');
  await is('хакатон: детали', client()('GET', `/api/hackathons/${hid}`), 200);
  await is('админ-статистика', A('GET', '/api/admin/stats'), 200);
  await is('логи недоступны User', a('GET', '/api/admin/logs'), 403);
  const logs = await is('логи (admin)', A('GET', '/api/admin/logs'), 200); assert.ok(logs.some(l => l.lvl === 'warn')); ok++; console.log('✓ попытки взлома попали в лог');
  await is('резервная копия', A('POST', '/api/admin/backup'), 201);
  assert.strictEqual((await A('GET', '/api/admin/backups'))[1].length >= 1, true); ok++; console.log('✓ бэкап существует');
  await is('админ не может разжаловать себя', A('PUT', '/api/admin/users/1', { role: 'user' }), 400);
  await is('бан Bob', A('PUT', `/api/admin/users/${bob.id}`, { banned: true }), 200);
  await is('сессия забаненного недействительна', b('GET', '/api/me'), 401);
  await is('забаненный не входит', client()('POST', '/api/login', { email: 'bob@t.io', password: pw }), 403);
  await is('гигантский запрос', c('POST', '/api/login', { email: 'a@t.io', password: 'x'.repeat(4e6) }), 413);
  let last; for (let i = 0; i < 10; i++) last = (await client()('POST', '/api/login', { email: 'victim@t.io', password: 'wrong-pass' }))[0];
  assert.strictEqual(last, 429); ok++; console.log('✓ защита от перебора пароля (429)');

  assert.strictEqual(ok, 70, 'исходный набор из 70 проверок должен остаться неизменным'); const BASE = ok;
  console.log('\n— Этап 1 (v1.1) —');
  const chk = async (name, f) => { await f(); ok++; console.log('✓', name) };
  const raw = (p, o = {}) => fetch(base + p, o), jh = { 'content-type': 'application/json', 'x-hh': '1' };
  const INDEX = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

  // ----- главная страница и статика -----
  await chk('GET / отдаёт index.html из корня (200, text/html, байт в байт)', async () => {
    const r = await raw('/'), t = await r.text();
    assert.strictEqual(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/); assert.strictEqual(t, INDEX);
  });
  await chk('GET /: заголовки безопасности (CSP, X-Frame-Options, nosniff)', async () => {
    const r = await raw('/'); assert.strictEqual(r.headers.get('x-frame-options'), 'DENY'); assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff'); assert.ok(r.headers.get('content-security-policy'));
  });
  await chk('GET /index.html и неизвестный путь → SPA (200, html)', async () => {
    for (const p of ['/index.html', '/какая-то/страница']) { const r = await raw(encodeURI(p)); assert.strictEqual(r.status, 200); assert.strictEqual(await r.text(), INDEX) }
  });
  await chk('HEAD / → 200', async () => assert.strictEqual((await raw('/', { method: 'HEAD' })).status, 200));
  await chk('POST / → 405', async () => assert.strictEqual((await raw('/', { method: 'POST', headers: jh, body: '{}' })).status, 405));
  await is('неизвестный API-маршрут → 404', client()('GET', '/api/nope'), 404);
  await chk('index.html: нет claude.use, скачивание через Blob и <a download>', () => { assert.ok(!INDEX.includes('claude.use')); assert.ok(INDEX.includes('createObjectURL') && INDEX.includes('a.download')) });

  // ----- ошибки авторизации и сессии -----
  await is('мусорный cookie → 401', client()('GET', '/api/me', null, { cookie: 'hh=zzz' }), 401);
  await is('несуществующий токен (64 hex) → 401', client()('GET', '/api/me', null, { cookie: 'hh=' + 'a'.repeat(64) }), 401);
  await is('админ-API без входа → 401', client()('GET', '/api/admin/users'), 401);
  await is('Organizer не имеет доступа к админ-API → 403', O('GET', '/api/admin/users'), 403);
  await is('Judge не может менять роли → 403', J('PUT', `/api/admin/users/${orgId}`, { role: 'admin' }), 403);
  await chk('Origin с чужого сайта → 403', async () => assert.strictEqual((await raw('/api/login', { method: 'POST', headers: { ...jh, origin: 'http://evil.example' }, body: '{}' })).status, 403));
  await chk('битый JSON → 400', async () => assert.strictEqual((await raw('/api/login', { method: 'POST', headers: jh, body: '{bad' })).status, 400));
  await chk('cookie сессии: HttpOnly, SameSite=Strict, без Secure по умолчанию; logout гасит токен на сервере', async () => {
    const r = await raw('/api/login', { method: 'POST', headers: jh, body: JSON.stringify({ email: 'alice@t.io', password: pw }) });
    const ck = r.headers.get('set-cookie'); assert.strictEqual(r.status, 200); assert.ok(/HttpOnly/.test(ck) && /SameSite=Strict/.test(ck) && !/Secure/.test(ck));
    const tok = ck.split(';')[0], me1 = await raw('/api/me', { headers: { cookie: tok } }); assert.strictEqual(me1.status, 200);
    assert.strictEqual((await raw('/api/logout', { method: 'POST', headers: { ...jh, cookie: tok }, body: '{}' })).status, 200);
    assert.strictEqual((await raw('/api/me', { headers: { cookie: tok } })).status, 401);
  });

  // ----- выдача ролей -----
  const meOf = async cl => (await cl('GET', '/api/me'))[1];
  await chk('/me: роли Administrator / Organizer / Judge выданы корректно', async () => {
    assert.strictEqual((await meOf(A)).role, 'admin'); assert.strictEqual((await meOf(O)).role, 'organizer'); assert.strictEqual((await meOf(J)).role, 'judge'); assert.strictEqual((await meOf(c)).role, 'user');
  });

  // ----- существующие функции: хакатоны -----
  await chk('список хакатонов содержит созданный (stage active, 2 участника)', async () => {
    const l = (await client()('GET', '/api/hackathons'))[1], x = l.find(h => h.id === hid); assert.ok(x); assert.strictEqual(x.stage, 'active'); assert.strictEqual(x.participants, 2);
  });
  await is('владелец обновляет хакатон', O('PUT', `/api/hackathons/${hid}`, { ...H, title: 'Test Hack v2' }), 200);
  await chk('изменение хакатона видно в деталях', async () => assert.strictEqual((await client()('GET', `/api/hackathons/${hid}`))[1].title, 'Test Hack v2'));
  await is('обычный пользователь не удаляет хакатон', a('DELETE', `/api/hackathons/${hid}`), 403);
  await is('владелец удаляет хакатон', O('DELETE', `/api/hackathons/${hid}`), 200);
  await is('удалённый хакатон → 404', client()('GET', `/api/hackathons/${hid}`), 404);
  await is('каскад: таблица лидеров удалённого хакатона → 404', client()('GET', `/api/hackathons/${hid}/leaderboard`), 404);

  // ----- вспомогательные средства для дополнительных экземпляров сервера -----
  const boot = async (p, data, extra = {}) => {
    const c = spawn('node', ['--no-warnings', path.join(__dirname, 'server.js')], { env: ENV(p, data, extra), stdio: ['ignore', 'pipe', 'pipe'] });
    c.out = ''; c.stdout.on('data', d => c.out += d); c.stderr.on('data', d => c.out += d); c.done = new Promise(r => c.on('exit', code => r(code))); procs.push(c);
    for (let i = 0; i < 60 && c.exitCode === null; i++) { try { await fetch(`http://127.0.0.1:${p}/`); break } catch { await new Promise(r => setTimeout(r, 100)) } }
    return c;
  };
  const halt = c => { c.kill('SIGTERM'); return c.done };
  const clientAt = b => () => { let ck = ''; return async (m, p, bd) => { const r = await fetch(b + p, { method: m, headers: { ...jh, cookie: ck }, body: bd ? JSON.stringify(bd) : undefined }); const s = r.headers.get('set-cookie'); if (s) ck = s.split(';')[0]; const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = t } return [r.status, j] } };
  const regAt = (cl, n, e, x = {}) => cl('POST', '/api/register', { name: n, email: e, password: pw, ...x });
  const { DatabaseSync } = require('node:sqlite');
  const dbq = (f, sql) => { const d = new DatabaseSync(f); try { return d.prepare(sql).all() } finally { d.close() } }, dbx = (f, sql) => { const d = new DatabaseSync(f); try { d.exec(sql) } finally { d.close() } };

  // ----- первоначальная настройка администратора: без ADMIN_EMAIL -----
  { const T = mk('hh-s1-'), P = 3998, C = clientAt(`http://127.0.0.1:${P}`); let s = await boot(P, T);
    await chk('без ADMIN_EMAIL сервер предупреждает, что администратора нет', () => assert.ok(/ADMIN_EMAIL/.test(s.out)));
    const f1 = C(), f2 = C(), u1 = await is('первый зарегистрированный пользователь НЕ становится admin', regAt(f1, 'First', 'first@t.io'), 201); assert.strictEqual(u1.role, 'user');
    assert.strictEqual((await is('второй пользователь — user', regAt(f2, 'Second', 'second@t.io'), 201)).role, 'user');
    await is('без администратора админ-API закрыт даже для первого пользователя', f1('GET', '/api/admin/users'), 403);
    await is('регистрация с невалидным email → 400', regAt(C(), 'Bad', 'not-an-email'), 400);
    await halt(s); s = await boot(P, T, { ADMIN_EMAIL: 'FIRST@T.IO' });
    const f1b = C(), lg = await is('данные пережили перезапуск: вход существующего пользователя', f1b('POST', '/api/login', { email: 'first@t.io', password: pw }), 200);
    assert.strictEqual(lg.role, 'admin'); ok++; console.log('✓ ADMIN_EMAIL (в любом регистре) назначает существующего пользователя администратором при запуске');
    const us = await is('админ видит обоих пользователей', f1b('GET', '/api/admin/users'), 200); assert.deepStrictEqual(us.map(u => u.role), ['admin', 'user']);
    await halt(s); }

  // ----- ADMIN_EMAIL + ADMIN_PASSWORD: администратор создаётся при запуске -----
  { const T = mk('hh-s2-'), P = 3997, C = clientAt(`http://127.0.0.1:${P}`), E = { ADMIN_EMAIL: 'root@t.io', ADMIN_PASSWORD: 'Str0ng-Pass!', ADMIN_NAME: 'Root' }; let s = await boot(P, T, E);
    const ad = C(), r = await is('администратор из окружения входит до первой регистрации', ad('POST', '/api/login', { email: 'root@t.io', password: 'Str0ng-Pass!' }), 200); assert.deepStrictEqual([r.role, r.name], ['admin', 'Root']);
    await is('неверный пароль администратора → 401', C()('POST', '/api/login', { email: 'root@t.io', password: 'wrong-pass-1' }), 401);
    await is('занять email администратора регистрацией нельзя → 409', regAt(C(), 'Evil', 'root@t.io'), 409);
    assert.strictEqual((await is('обычная регистрация → user', regAt(C(), 'Plain', 'plain@t.io'), 201)).role, 'user');
    await halt(s); s = await boot(P, T, E); const ad2 = C();
    await is('перезапуск не дублирует администратора и не меняет пароль', ad2('POST', '/api/login', { email: 'root@t.io', password: 'Str0ng-Pass!' }), 200);
    assert.strictEqual((await is('список пользователей после перезапуска', ad2('GET', '/api/admin/users'), 200)).length, 2);
    await halt(s);
    const w = await boot(3994, T, { ...E, ADMIN_PASSWORD: 'short' });
    await chk('слишком короткий ADMIN_PASSWORD → ошибка конфигурации (exit 1)', async () => { assert.strictEqual(await w.done, 1); assert.ok(/ADMIN_PASSWORD/.test(w.out)) });
    const w2 = await boot(3994, T, { ADMIN_PASSWORD: 'Str0ng-Pass!' });
    await chk('ADMIN_PASSWORD без ADMIN_EMAIL → ошибка конфигурации (exit 1)', async () => { assert.strictEqual(await w2.done, 1); assert.ok(/ADMIN_EMAIL/.test(w2.out)) }); }

  // ----- только ADMIN_EMAIL + SECURE -----
  { const T = mk('hh-s3-'), P = 3996, B = `http://127.0.0.1:${P}`, C = clientAt(B), s = await boot(P, T, { ADMIN_EMAIL: 'Boss@T.io', SECURE: 'true' });
    const b = await is('регистрация с ADMIN_EMAIL (в другом регистре) → admin', regAt(C(), 'Boss', 'BOSS@t.io'), 201); assert.deepStrictEqual([b.role, b.email], ['admin', 'boss@t.io']);
    assert.strictEqual((await is('остальные регистрируются как user', regAt(C(), 'Other', 'other@t.io'), 201)).role, 'user');
    await is('второго администратора регистрацией не создать', regAt(C(), 'Boss2', 'boss@t.io'), 409);
    await chk('SECURE=true добавляет флаг Secure к cookie', async () => { const r = await fetch(B + '/api/login', { method: 'POST', headers: jh, body: JSON.stringify({ email: 'boss@t.io', password: pw }) }); assert.ok(/; Secure/.test(r.headers.get('set-cookie'))) });
    await chk('главная страница открывается и при включённом SECURE', async () => assert.strictEqual((await fetch(B + '/')).status, 200));
    await halt(s); }

  // ----- версионирование схемы и миграции -----
  { const T = mk('hh-s4-'), P = 3995, F = path.join(T, 'hh.db'), BKD = path.join(T, 'backups'), C = clientAt(`http://127.0.0.1:${P}`), baks = () => fs.readdirSync(BKD).filter(f => f.endsWith('.bak')), vers = () => dbq(F, 'SELECT version FROM schema_version ORDER BY version').map(r => r.version);
    const idx = () => dbq(F, "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'").length, dropIdx = () => dbq(F, "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'").forEach(r => dbx(F, `DROP INDEX ${r.name}`));
    let s = await boot(P, T, { ADMIN_EMAIL: 'mig-admin@t.io' });
    await regAt(C(), 'Mig', 'mig@t.io'); await regAt(C(), 'MigAdmin', 'mig-admin@t.io'); await halt(s);
    await chk('чистая база: schema_version = [1, 2, 3, 4, 5], индексы созданы, копия не нужна', () => { assert.deepStrictEqual(vers(), [1, 2, 3, 4, 5]); assert.ok(idx() >= 9); assert.strictEqual(baks().length, 0); assert.ok(/Миграция 1/.test(s.out) && /Миграция 2/.test(s.out)) });
    // база версии 1.0: без schema_version и без индексов, но с данными
    dbx(F, 'DROP TABLE schema_version'); dropIdx();
    s = await boot(P, T, { ADMIN_EMAIL: 'mig-admin@t.io' });
    await chk('база v1.0 (без schema_version) мигрирует: версии [1, 2, 3, 4, 5], индексы на месте', () => { assert.deepStrictEqual(vers(), [1, 2, 3, 4, 5]); assert.ok(idx() >= 9) });
    await is('данные после миграции сохранены: вход пользователя', C()('POST', '/api/login', { email: 'mig@t.io', password: pw }), 200);
    await chk('перед миграцией сделана копия, в ней 2 пользователя', () => { const b = baks().filter(f => f.startsWith('pre-migrate-v0-')); assert.strictEqual(b.length, 1); assert.strictEqual(dbq(path.join(BKD, b[0]), 'SELECT COUNT(*) n FROM users')[0].n, 2) });
    await halt(s);
    // база версии 1: применена только миграция 1
    dbx(F, 'DELETE FROM schema_version WHERE version>1'); dropIdx();
    s = await boot(P, T, { ADMIN_EMAIL: 'mig-admin@t.io' });
    await chk('база с версией 1 доезжает до 5, есть копия pre-migrate-v1', () => { assert.deepStrictEqual(vers(), [1, 2, 3, 4, 5]); assert.ok(idx() >= 9); assert.strictEqual(baks().filter(f => f.startsWith('pre-migrate-v1-')).length, 1) });
    await is('после второй миграции данные на месте', C()('POST', '/api/login', { email: 'mig@t.io', password: pw }), 200);
    await halt(s); const before = baks().length;
    s = await boot(P, T, { ADMIN_EMAIL: 'mig-admin@t.io' });
    await chk('повторный запуск ничего не мигрирует и не плодит копии', () => { assert.deepStrictEqual(vers(), [1, 2, 3, 4, 5]); assert.strictEqual(baks().length, before); assert.ok(!/Миграция/.test(s.out)) });
    await halt(s);
    // база от более новой версии приложения
    dbx(F, "INSERT INTO schema_version(version,name) VALUES(999,'future')");
    const n = await boot(P, T, { ADMIN_EMAIL: 'mig-admin@t.io' });
    await chk('схема новее приложения → сервер не стартует (exit 1), данные не тронуты', async () => { assert.strictEqual(await n.done, 1); assert.ok(/новее/.test(n.out)); assert.strictEqual(dbq(F, 'SELECT COUNT(*) n FROM users')[0].n, 2) }); }

  console.log(`\nВсе проверки пройдены: ${ok} (исходных v1.0: ${BASE}, этап 1: ${ok - BASE})`);
})().catch(e => { console.error('\n✗', e.message); process.exitCode = 1 }).finally(() => { srv.kill(); procs.forEach(p => p.kill()); [DATA, ...tmps].forEach(d => fs.rmSync(d, { recursive: true, force: true })) });
