// Cria ou atualiza um afiliado (ou admin).
// Uso, dentro do container:
//   docker compose exec app node criar-usuario.js \
//     --email ana@exemplo.com --nome "Ana Ribeiro" --senha "uma-senha-forte" \
//     --perfil @casa.garimpada --nicho "Casa e decoração" \
//     --grupo-link https://chat.whatsapp.com/XXXX --instagram https://instagram.com/casa.garimpada \
//     --instancia ana --grupo-id 120363000000000000@g.us --coleta "casa decoracao" \
//     --status ativo --meta 4000 [--papel admin]
const bcrypt = require('bcryptjs');
const { db } = require('./index');

const a = {}; process.argv.slice(2).forEach((v, i, arr) => { if (v.startsWith('--')) a[v.slice(2)] = arr[i + 1]; });
(async () => {
  if (!a.email || !a.nome) { console.error('Informe pelo menos --email e --nome'); process.exit(1); }
  const [ja] = (await db.query('select id from usuarios where lower(email)=lower($1)', [a.email])).rows;
  if (!ja && !a.senha) { console.error('Usuário novo: informe --senha'); process.exit(1); }
  const campos = {
    papel: a.papel || (ja ? undefined : 'afiliado'), nome: a.nome, email: a.email,
    senha_hash: a.senha ? await bcrypt.hash(a.senha, 12) : undefined,
    perfil: a.perfil, nicho: a.nicho, link_grupo: a['grupo-link'], link_instagram: a.instagram,
    evolution_instancia: a.instancia, whatsapp_grupo_id: a['grupo-id'], palavra_chave_coleta: a.coleta, status: a.status
  };
  const k = Object.keys(campos).filter(x => campos[x] !== undefined), v = k.map(x => campos[x]);
  let id;
  if (ja) { id = ja.id; await db.query(`update usuarios set ${k.map((x, i) => `${x}=$${i + 2}`).join(',')} where id=$1`, [id, ...v]); }
  else id = (await db.query(`insert into usuarios(${k.join(',')}) values(${k.map((_, i) => '$' + (i + 1)).join(',')}) returning id`, v)).rows[0].id;
  if (a.meta) {
    const mes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()).slice(0, 7);
    await db.query(`insert into metas(afiliado,mes,valor) values($1,$2,$3) on conflict (afiliado,mes) do update set valor=excluded.valor`, [id, mes, +a.meta]);
  }
  console.log((ja ? 'Atualizado' : 'Criado') + ` usuário #${id} (${a.email})`);
  await db.end();
})().catch(e => { console.error(e.message); process.exit(1); });
