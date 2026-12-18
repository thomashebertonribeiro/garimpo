-- garimpo. — esquema do banco (PostgreSQL 14+)
-- Rodado automaticamente pelo container do Postgres na primeira subida.

create table if not exists usuarios (
  id                  serial primary key,
  papel               text not null check (papel in ('afiliado','admin')),
  nome                text not null,
  email               text not null unique,
  senha_hash          text not null,            -- bcrypt; nunca a senha
  perfil              text,                     -- @ do Instagram
  nicho               text,
  link_grupo          text,
  link_instagram      text,
  membros_grupo       integer not null default 0,
  status              text not null default 'onboarding' check (status in ('ativo','piloto','onboarding')),
  evolution_instancia text,                     -- nome da instância na Evolution API
  whatsapp_grupo_id   text,                     -- JID do grupo, ex.: 1203630...@g.us
  palavra_chave_coleta text,                    -- termo usado pela coleta de produtos
  criado_em           timestamptz not null default now()
);

create table if not exists comissoes (
  id          serial primary key,
  afiliado    integer not null references usuarios(id) on delete cascade,
  plataforma  text not null check (plataforma in ('Shopee','Mercado Livre','TikTok')),
  valor       numeric(12,2) not null check (valor >= 0),
  status      text not null check (status in ('estimada','confirmada','paga')),
  data        date not null,
  produto     text,
  origem      text not null default 'csv',
  criado_em   timestamptz not null default now()
);
create index if not exists comissoes_af_data on comissoes(afiliado, data);

create table if not exists cliques_e_pedidos (
  afiliado  integer not null references usuarios(id) on delete cascade,
  data      date not null,
  cliques   integer not null default 0,
  pedidos   integer not null default 0,
  primary key (afiliado, data)
);

create table if not exists produtos_pauta (
  id          serial primary key,
  afiliado    integer not null references usuarios(id) on delete cascade,
  data        date not null,                     -- dia em que a oferta vai para o grupo
  titulo      text not null,
  preco       numeric(12,2) not null,
  nota        numeric(2,1),
  foto        text,                              -- URL da foto
  link        text not null,                     -- link de afiliado
  plataforma  text not null default 'Shopee',
  ordem       integer not null default 0,
  aprovado    boolean,                           -- null = na pauta, false = tirado, true = aprovado
  enviado_em  timestamptz,                       -- preenchido quando o disparo sai
  unique (afiliado, data, link)
);
create index if not exists pauta_af_data on produtos_pauta(afiliado, data);

create table if not exists aprovacoes_pauta (
  afiliado    integer not null references usuarios(id) on delete cascade,
  data        date not null,
  aprovado_em timestamptz not null default now(),
  primary key (afiliado, data)
);

create table if not exists funil_diario (
  afiliado        integer not null references usuarios(id) on delete cascade,
  data            date not null,
  alcance         integer not null default 0,
  comentarios     integer not null default 0,
  dms             integer not null default 0,
  cliques         integer not null default 0,
  entradas_grupo  integer not null default 0,
  primary key (afiliado, data)
);
-- disparos enviados/total vêm de produtos_pauta (aprovado / enviado_em) do mesmo dia

create table if not exists metas (
  afiliado  integer not null references usuarios(id) on delete cascade,
  mes       text not null,          -- 'AAAA-MM'
  valor     numeric(12,2) not null,
  primary key (afiliado, mes)
);

-- quando cada fonte mandou dados pela última vez (mostrado na tela no lugar de "tempo real")
create table if not exists sincronizacoes (
  afiliado  integer not null references usuarios(id) on delete cascade,
  fonte     text not null check (fonte in ('comissoes','funil','pauta','whatsapp','membros','cliques')),
  ultima    timestamptz not null default now(),
  primary key (afiliado, fonte)
);
