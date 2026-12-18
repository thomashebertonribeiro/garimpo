// garimpo. — servidor da API
// Express + PostgreSQL. Serve o app (public/) e as rotas /api.
// Cada rota de afiliado filtra por req.user.id: um afiliado nunca lê dados de outro.

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool, types } = require('pg');

types.setTypeParser(1082, v => v);              // date -> 'AAAA-MM-DD'
types.setTypeParser(1700, v => parseFloat(v));  // numeric -> número

const {
  DATABASE_URL, JWT_SECRET, WEBHOOK_TOKEN,
  ADMIN_EMAIL, ADMIN_SENHA, PORT = 3000, COOKIE_SECURE = 'true'
} = process.env;
if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('Defina JWT_SECRET com 32+ caracteres no .env');
if (!WEBHOOK_TOKEN || WEBHOOK_TOKEN.length < 24) throw new Error('Defina WEBHOOK_TOKEN com 24+ caracteres no .env');

const db = new Pool({ connectionString: DATABASE_URL });
const q = (sql, p) => db.query(sql, p).then(r => r.rows);

/* ---------- datas no fuso de São Paulo ---------- */
const hojeSP = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const addDias = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mesDe = iso => iso.slice(0, 7);
const primeiroDia = (iso, mesesAtras = 0) => { const d = new Date(iso.slice(0, 7) + '-01T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() - mesesAtras); return d.toISOString().slice(0, 10); };
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());

/* ---------- autenticação ---------- */
const COOKIE = 'garimpo_sessao';
function emitir(res, u) {
  const t = jwt.sign({ id: u.id, papel: u.papel }, JWT_SECRET, { expiresIn: '30d' });
  res.cookie(COOKIE, t, { httpOnly: true, sameSite: 'lax', secure: COOKIE_SECURE !== 'false', maxAge: 30 * 864e5 });
}
async function auth(req, res, next) {
  try {
    const p = jwt.verify(req.cookies[COOKIE] || '', JWT_SECRET);
    const [u] = await q('select id, papel, nome, email from usuarios where id=$1', [p.id]);
    if (!u) throw 0;
    req.user = u; next();
  } catch { res.status(401).json({ erro: 'Sessão expirada. Entre de novo.' }); }
}
const soAdmin = (req, res, next) => req.user.papel === 'admin' ? next() : res.status(403).json({ erro: 'Só para admin.' });
const soAfiliado = (req, res, next) => req.user.papel === 'afiliado' ? next() : res.status(403).json({ erro: 'Só para afiliados.' });

// limite simples de tentativas de login (por IP)
const tentativas = new Map();
function limitarLogin(req, res, next) {
  const k = req.ip, agora = Date.now(), t = (tentativas.get(k) || []).filter(x => agora - x < 15 * 60e3);
  if (t.length >= 10) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde 15 minutos.' });
  t.push(agora); tentativas.set(k, t); next();
}

// webhooks e rotas do n8n: token compartilhado no cabeçalho X-Garimpo-Token
function webhook(req, res, next) {
  const t = String(req.get('x-garimpo-token') || '');
  const ok = t.length === WEBHOOK_TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(WEBHOOK_TOKEN));
  ok ? next() : res.status(401).json({ erro: 'Token inválido' });
}
const marcarSync = (afiliado, fonte) => q(
  `insert into sincronizacoes(afiliado,fonte,ultima) values($1,$2,now())
   on conflict (afiliado,fonte) do update set ultima=now()`, [afiliado, fonte]);

const wrap = fn => (req, res) => fn(req, res).catch(e => { if (!e.status) console.error(e); res.status(e.status || 500).json({ erro: e.status ? e.message : 'Erro no servidor. Tente de novo.' }); });
const falha = (status, msg) => Object.assign(new Error(msg), { status });

/* ---------- rotas públicas ---------- */
app.get('/api/saude', (req, res) => res.json({ app: 'garimpo', ok: true, hoje: hojeSP() }));

app.post('/api/login', limitarLogin, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), senha = String(req.body.senha || '');
  if (!email || !senha) throw falha(400, 'Preencha e-mail e senha.');
  const [u] = await q('select * from usuarios where lower(email)=$1', [email]);
  if (!u || !(await bcrypt.compare(senha, u.senha_hash))) throw falha(401, 'E-mail ou senha incorretos. Confira e tente de novo.');
  emitir(res, u);
  res.json({ usuario: { id: u.id, papel: u.papel, nome: u.nome, email: u.email } });
}));
app.post('/api/logout', (req, res) => { res.clearCookie(COOKIE); res.json({ ok: true }); });
app.get('/api/me', auth, (req, res) => res.json({ usuario: req.user }));

/* ---------- afiliado ---------- */
async function streakDe(afiliado, hoje) {
  const datas = new Set((await q(
    `select data from aprovacoes_pauta where afiliado=$1 and data >= $2::date - 400 order by data desc`, [afiliado, hoje]
  )).map(r => r.data));
  let d = datas.has(addDias(hoje, 1)) ? addDias(hoje, 1) : hoje, n = 0;
  while (datas.has(d)) { n++; d = addDias(d, -1); }
  return n;
}

app.get('/api/bootstrap', auth, soAfiliado, wrap(async (req, res) => {
  const id = req.user.id, hoje = hojeSP(), amanha = addDias(hoje, 1), mes = mesDe(hoje);
  const [usuario] = await q(`select id,papel,nome,email,perfil,nicho,link_grupo,link_instagram,membros_grupo,status,
                               (evolution_instancia is not null and whatsapp_grupo_id is not null) as whatsapp_configurado
                             from usuarios where id=$1`, [id]);
  const [comissoes, cliques, pauta, funil, metas, syncs, aprov, totais, streak] = await Promise.all([
    q(`select id,plataforma,valor,status,data,produto from comissoes where afiliado=$1 and data >= $2 order by data`, [id, primeiroDia(hoje, 5)]),
    q(`select data,cliques,pedidos from cliques_e_pedidos where afiliado=$1 and data >= $2`, [id, primeiroDia(hoje)]),
    q(`select id,data,titulo,preco,nota,foto,link,plataforma,aprovado from produtos_pauta where afiliado=$1 and data=$2 order by ordem,id`, [id, amanha]),
    q(`select f.data::text as data, f.alcance,f.comentarios,f.dms,f.cliques,f.entradas_grupo,
              coalesce(p.total,0)::int as disparos_total, coalesce(p.enviados,0)::int as disparos_enviados
         from generate_series($2::date - 6, $2::date, '1 day') g(dia)
         left join funil_diario f on f.afiliado=$1 and f.data=g.dia::date
         left join (select data, count(*) filter (where aprovado) total, count(*) filter (where enviado_em is not null) enviados
                      from produtos_pauta where afiliado=$1 group by data) p on p.data=g.dia::date
        where f.data is not null order by f.data desc`, [id, hoje]),
    q(`select mes,valor from metas where afiliado=$1 and mes=$2`, [id, mes]),
    q(`select fonte, ultima from sincronizacoes where afiliado=$1`, [id]),
    q(`select aprovado_em from aprovacoes_pauta where afiliado=$1 and data=$2`, [id, amanha]),
    q(`select coalesce((select sum(cliques) from cliques_e_pedidos where afiliado=$1 and data >= $2),
                       (select sum(cliques) from funil_diario where afiliado=$1 and data >= $2), 0)::int as cliques,
              coalesce((select sum(pedidos) from cliques_e_pedidos where afiliado=$1 and data >= $2),
                       (select count(*) from comissoes where afiliado=$1 and data >= $2), 0)::int as pedidos`, [id, primeiroDia(hoje)]),
    streakDe(id, hoje)                                  // em paralelo com as outras consultas
  ]);
  const sync = Object.fromEntries(syncs.map(s => [s.fonte, s.ultima]));
  const recente = f => !!sync[f] && Date.now() - new Date(sync[f]) < 48 * 36e5;
  res.json({
    hoje, amanha, mes, usuario, comissoes, cliques_e_pedidos: cliques, produtos_pauta: pauta, funil_diario: funil,
    meta: metas[0]?.valor || 0, sync, totais_mes: totais[0],
    streak, aprovado_em: aprov[0]?.aprovado_em || null,
    integracoes: {
      instagramDM: { conectado: recente('funil'), ultima: sync.funil || null },
      whatsapp: { conectado: usuario.whatsapp_configurado && recente('whatsapp'), configurado: usuario.whatsapp_configurado, ultima: sync.whatsapp || null },
      coleta: { conectado: recente('pauta'), ultima: sync.pauta || null }
    }
  });
}));

app.post('/api/pauta/:id(\\d+)', auth, soAfiliado, wrap(async (req, res) => {
  const fora = !!req.body.fora;
  const r = await q(`update produtos_pauta set aprovado = case when $3 then false else null end
                     where id=$1 and afiliado=$2 and enviado_em is null
                       and not exists (select 1 from aprovacoes_pauta a where a.afiliado=$2 and a.data=produtos_pauta.data)
                     returning id`, [req.params.id, req.user.id, fora]);
  if (!r.length) throw falha(409, 'Este item não pode mais ser alterado. Reabra a pauta para editar.');
  res.json({ ok: true });
}));

app.post('/api/pauta/aprovar', auth, soAfiliado, wrap(async (req, res) => {
  const id = req.user.id, hoje = hojeSP(), data = ISO.test(req.body.data) ? req.body.data : addDias(hoje, 1);
  const c = await db.connect();
  try {
    await c.query('begin');
    const n = (await c.query(`update produtos_pauta set aprovado=true where afiliado=$1 and data=$2 and aprovado is not false returning id`, [id, data])).rowCount;
    if (!n) throw falha(400, 'Não há itens na pauta para aprovar.');
    await c.query(`insert into aprovacoes_pauta(afiliado,data) values($1,$2) on conflict (afiliado,data) do update set aprovado_em=now()`, [id, data]);
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  const [a] = await q(`select aprovado_em from aprovacoes_pauta where afiliado=$1 and data=$2`, [id, data]);
  res.json({ ok: true, aprovado_em: a.aprovado_em, streak: await streakDe(id, hoje) });
}));

app.post('/api/pauta/reabrir', auth, soAfiliado, wrap(async (req, res) => {
  const id = req.user.id, data = ISO.test(req.body.data) ? req.body.data : addDias(hojeSP(), 1);
  const [ja] = await q(`select count(*)::int n from produtos_pauta where afiliado=$1 and data=$2 and enviado_em is not null`, [id, data]);
  if (ja.n) throw falha(409, 'O disparo deste dia já começou. Não dá para reabrir.');
  await q(`delete from aprovacoes_pauta where afiliado=$1 and data=$2`, [id, data]);
  await q(`update produtos_pauta set aprovado=null where afiliado=$1 and data=$2 and aprovado=true`, [id, data]);
  res.json({ ok: true, streak: await streakDe(id, hojeSP()) });
}));

// Importação de comissões (a prévia é feita no app; aqui valida de novo antes de gravar)
const PLATS = { 'shopee': 'Shopee', 'mercado livre': 'Mercado Livre', 'mercadolivre': 'Mercado Livre', 'tiktok': 'TikTok' };
app.post('/api/comissoes/importar', auth, soAfiliado, wrap(async (req, res) => {
  const linhas = Array.isArray(req.body.linhas) ? req.body.linhas.slice(0, 5000) : [];
  const ok = linhas.map(l => ({
    data: String(l.data || ''), plataforma: PLATS[String(l.plataforma || '').toLowerCase()],
    valor: Number(l.valor), status: String(l.status || '').toLowerCase(), produto: l.produto ? String(l.produto).slice(0, 200) : null
  })).filter(l => ISO.test(l.data) && l.plataforma && l.valor >= 0 && ['estimada', 'confirmada', 'paga'].includes(l.status));
  if (!ok.length) throw falha(400, 'Nenhuma linha válida para gravar.');
  const c = await db.connect();
  try {
    await c.query('begin');
    for (const l of ok) await c.query(`insert into comissoes(afiliado,plataforma,valor,status,data,produto,origem) values($1,$2,$3,$4,$5,$6,'csv')`,
      [req.user.id, l.plataforma, l.valor, l.status, l.data, l.produto]);
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  await marcarSync(req.user.id, 'comissoes');
  res.json({ ok: true, gravadas: ok.length, ignoradas: linhas.length - ok.length });
}));

/* ---------- admin ---------- */
app.get('/api/admin/contas', auth, soAdmin, wrap(async (req, res) => {
  const hoje = hojeSP();
  const contas = await q(`select u.id,u.nome,u.perfil,u.nicho,u.membros_grupo,u.status,
                            coalesce(sum(c.valor) filter (where c.status in ('confirmada','paga')),0) as comissao_mes
                          from usuarios u left join comissoes c on c.afiliado=u.id and c.data >= $1
                          where u.papel='afiliado' group by u.id order by comissao_mes desc`, [primeiroDia(hoje)]);
  const [s] = await q(`select max(ultima) as ultima from sincronizacoes where fonte='comissoes'`);
  res.json({ hoje, contas, ultima_atualizacao: s.ultima });
}));

/* =========================================================================
   WEBHOOKS / ROTAS DO n8n  (cabeçalho X-Garimpo-Token obrigatório)
   ========================================================================= */
async function acharAfiliado(b) {
  if (b.afiliado_id) { const [u] = await q(`select id from usuarios where id=$1 and papel='afiliado'`, [b.afiliado_id]); if (u) return u.id; }
  if (b.perfil) { const p = '@' + String(b.perfil).replace(/^@/, '').toLowerCase(); const [u] = await q(`select id from usuarios where lower(perfil)=$1`, [p]); if (u) return u.id; }
  if (b.grupo_id) { const [u] = await q(`select id from usuarios where whatsapp_grupo_id=$1`, [b.grupo_id]); if (u) return u.id; }
  throw falha(404, 'Afiliado não encontrado (envie afiliado_id, perfil ou grupo_id).');
}

// Lista de afiliados com o que o n8n precisa (instância, grupo, palavra da coleta)
app.get('/api/n8n/afiliados', webhook, wrap(async (req, res) => {
  res.json(await q(`select id,perfil,nicho,status,evolution_instancia,whatsapp_grupo_id,palavra_chave_coleta
                    from usuarios where papel='afiliado' and status <> 'onboarding'`));
}));

// INTEGRAÇÃO 1 — ZernFlow (via n8n): soma ou define métricas do funil do dia
// body: { perfil|afiliado_id, data?, somar?: {comentarios:1, dms:1, cliques:1}, definir?: {alcance:18000} }
const CAMPOS_FUNIL = ['alcance', 'comentarios', 'dms', 'cliques', 'entradas_grupo'];
app.post('/api/webhooks/funil', webhook, wrap(async (req, res) => {
  const af = await acharAfiliado(req.body), data = ISO.test(req.body.data) ? req.body.data : hojeSP();
  await q(`insert into funil_diario(afiliado,data) values($1,$2) on conflict do nothing`, [af, data]);
  const sets = [], vals = [af, data];
  for (const [k, v] of Object.entries(req.body.somar || {})) if (CAMPOS_FUNIL.includes(k) && Number.isFinite(+v)) { vals.push(+v); sets.push(`${k}=${k}+$${vals.length}`); }
  for (const [k, v] of Object.entries(req.body.definir || {})) if (CAMPOS_FUNIL.includes(k) && Number.isFinite(+v)) { vals.push(+v); sets.push(`${k}=$${vals.length}`); }
  if (sets.length) await q(`update funil_diario set ${sets.join(',')} where afiliado=$1 and data=$2`, vals);
  await marcarSync(af, 'funil');
  res.json({ ok: true, afiliado: af, data });
}));

// INTEGRAÇÃO 2a — Evolution (via n8n): pessoas que entraram/saíram do grupo
// body: { grupo_id, entraram: n, sairam: n }
app.post('/api/webhooks/grupo', webhook, wrap(async (req, res) => {
  const af = await acharAfiliado(req.body), ent = Math.max(0, +req.body.entraram || 0), sai = Math.max(0, +req.body.sairam || 0), data = hojeSP();
  await q(`insert into funil_diario(afiliado,data,entradas_grupo) values($1,$2,$3)
           on conflict (afiliado,data) do update set entradas_grupo=funil_diario.entradas_grupo+$3`, [af, data, ent]);
  await q(`update usuarios set membros_grupo=greatest(0,membros_grupo+$2-$3) where id=$1`, [af, ent, sai]);
  await marcarSync(af, 'whatsapp');
  res.json({ ok: true });
}));

// INTEGRAÇÃO 2b — contagem exata de membros (n8n consulta a Evolution 1x por dia)
app.post('/api/webhooks/membros', webhook, wrap(async (req, res) => {
  const af = await acharAfiliado(req.body), n = Math.max(0, parseInt(req.body.membros, 10) || 0);
  await q(`update usuarios set membros_grupo=$2 where id=$1`, [af, n]);
  await marcarSync(af, 'membros');
  res.json({ ok: true });
}));

// INTEGRAÇÃO 2c — disparo: próximos itens aprovados de hoje ainda não enviados
app.get('/api/n8n/disparos', webhook, wrap(async (req, res) => {
  const lim = Math.min(10, Math.max(1, parseInt(req.query.limite, 10) || 2));
  const itens = await q(`select * from (
      select p.id, p.afiliado as afiliado_id, u.evolution_instancia as instancia, u.whatsapp_grupo_id as grupo_id,
             p.titulo, p.preco, p.nota, p.foto, p.link, p.plataforma,
             row_number() over (partition by p.afiliado order by p.ordem, p.id) as n
        from produtos_pauta p join usuarios u on u.id=p.afiliado
       where p.data=$1 and p.aprovado=true and p.enviado_em is null
         and u.evolution_instancia is not null and u.whatsapp_grupo_id is not null) x
     where n <= $2 order by afiliado_id, n`, [hojeSP(), lim]);
  const brl = v => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  res.json(itens.map(i => ({ ...i, legenda: `*${i.titulo}*\n\n💰 ${brl(i.preco)}${i.nota ? `   ⭐ ${String(i.nota).replace('.', ',')}` : ''}\n🛒 ${i.plataforma}\n\n👉 ${i.link}` })));
}));
app.post('/api/n8n/disparos/:id/enviado', webhook, wrap(async (req, res) => {
  const [r] = await q(`update produtos_pauta set enviado_em=now() where id=$1 and enviado_em is null returning afiliado`, [req.params.id]);
  if (r) await marcarSync(r.afiliado, 'whatsapp');
  res.json({ ok: !!r });
}));

// INTEGRAÇÃO 3 — coleta de produtos (n8n): grava a pauta de um dia
// body: { afiliado_id, data?, itens: [{titulo, preco, nota, foto, link, plataforma}] }
app.post('/api/webhooks/pauta', webhook, wrap(async (req, res) => {
  const af = await acharAfiliado(req.body), data = ISO.test(req.body.data) ? req.body.data : addDias(hojeSP(), 1);
  const [aprov] = await q(`select 1 from aprovacoes_pauta where afiliado=$1 and data=$2`, [af, data]);
  if (aprov) throw falha(409, 'A pauta deste dia já foi aprovada pelo afiliado.');
  const itens = (Array.isArray(req.body.itens) ? req.body.itens : []).slice(0, 40)
    .filter(i => i && i.titulo && i.link && Number.isFinite(+i.preco));
  let gravados = 0;
  for (const [k, i] of itens.entries()) {
    await q(`insert into produtos_pauta(afiliado,data,titulo,preco,nota,foto,link,plataforma,ordem)
             values($1,$2,$3,$4,$5,$6,$7,$8,$9)
             on conflict (afiliado,data,link) do update set titulo=excluded.titulo, preco=excluded.preco, nota=excluded.nota, foto=excluded.foto, ordem=excluded.ordem`,
      [af, data, String(i.titulo).slice(0, 160), +i.preco, i.nota == null ? null : Math.min(5, +i.nota), i.foto || null, String(i.link), PLATS[String(i.plataforma || 'shopee').toLowerCase()] || 'Shopee', k]);
    gravados++;
  }
  await marcarSync(af, 'pauta');
  res.json({ ok: true, data, gravados });
}));

// Cliques e pedidos do dia (relatório da Shopee/ML, se você automatizar)
app.post('/api/webhooks/cliques', webhook, wrap(async (req, res) => {
  const af = await acharAfiliado(req.body), data = ISO.test(req.body.data) ? req.body.data : hojeSP();
  await q(`insert into cliques_e_pedidos(afiliado,data,cliques,pedidos) values($1,$2,$3,$4)
           on conflict (afiliado,data) do update set cliques=excluded.cliques, pedidos=excluded.pedidos`,
    [af, data, Math.max(0, +req.body.cliques || 0), Math.max(0, +req.body.pedidos || 0)]);
  await marcarSync(af, 'cliques');
  res.json({ ok: true });
}));

/* ---------- link do grupo com contagem de cliques ----------
   Use https://SEU-DOMINIO/g/casa.garimpada como link na DM do ZernFlow:
   conta 1 clique no funil do dia e redireciona para o convite do grupo. */
app.get('/g/:perfil', wrap(async (req, res) => {
  const p = '@' + String(req.params.perfil).replace(/^@/, '').toLowerCase();
  const [u] = await q(`select id, link_grupo from usuarios where lower(perfil)=$1 and papel='afiliado'`, [p]);
  if (!u || !u.link_grupo) return res.status(404).send('Grupo não encontrado.');
  if (!/bot|preview|facebookexternalhit|whatsapp/i.test(req.get('user-agent') || '')) {   // ignora pré-visualizações de link
    await q(`insert into funil_diario(afiliado,data,cliques) values($1,$2,1)
             on conflict (afiliado,data) do update set cliques=funil_diario.cliques+1`, [u.id, hojeSP()]);
    await marcarSync(u.id, 'funil');
  }
  res.redirect(302, u.link_grupo);
}));

/* ---------- app ---------- */
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m' }));
app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use('/api', (req, res) => res.status(404).json({ erro: 'Rota não encontrada' }));

/* ---------- primeira subida: cria o admin a partir do .env ---------- */
async function iniciar() {
  for (let i = 0; i < 30; i++) { try { await db.query('select 1'); break; } catch { await new Promise(r => setTimeout(r, 2000)); } }
  if (ADMIN_EMAIL && ADMIN_SENHA) {
    const [ja] = await q(`select id from usuarios where lower(email)=lower($1)`, [ADMIN_EMAIL]);
    if (!ja) {
      await q(`insert into usuarios(papel,nome,email,senha_hash,status) values('admin','Admin',$1,$2,'ativo')`, [ADMIN_EMAIL, await bcrypt.hash(ADMIN_SENHA, 12)]);
      console.log('Admin criado:', ADMIN_EMAIL);
    }
  }
  app.listen(PORT, () => console.log(`garimpo. na porta ${PORT}`));
}
if (require.main === module) iniciar();
module.exports = { app, db, iniciar };
