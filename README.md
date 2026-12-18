# garimpo. — instalação na VPS

App de afiliados com login real, banco Postgres e integração com **ZernFlow** (Instagram), **n8n** e **Evolution API** (grupo de WhatsApp).

```
Instagram ──ZernFlow──▶ n8n ──▶ garimpo. (API + Postgres) ◀── você aprova a pauta no app
                                   ▲        │
          Shopee Open API ──n8n────┘        └──n8n──▶ Evolution API ──▶ grupo do WhatsApp
                                                         │
                         entradas no grupo ◀──n8n────────┘
```

## O que vem no pacote

| Pasta | O que é |
|---|---|
| `app/` | servidor Node (Express) + o app em `public/index.html` |
| `db/schema.sql` | tabelas: usuarios, comissoes, cliques_e_pedidos, produtos_pauta, aprovacoes_pauta, funil_diario, metas, sincronizacoes |
| `n8n/` | 5 workflows prontos para importar |
| `docker-compose.yml` | Postgres + app (Evolution opcional, comentada) |

## 1. Subir o app

Na VPS, com Docker instalado:

```bash
unzip garimpo.zip && cd garimpo-app
cp .env.example .env
nano .env                       # troque TODOS os valores (use: openssl rand -hex 32)
docker compose up -d --build
docker compose logs -f app      # deve aparecer "Admin criado" e "garimpo. na porta 3000"
```

O app fica em `127.0.0.1:3010`. Publique com HTTPS no seu proxy (Traefik, Nginx, Caddy ou Easypanel), por exemplo em `https://garimpo.seudominio.com.br`. O login usa cookie seguro, então **precisa de HTTPS**.

> Usa Easypanel? Crie um serviço "App" apontando para a pasta `app/` (Dockerfile) e um Postgres; cole as variáveis do `.env` e rode o `db/schema.sql` no banco uma vez.

## 2. Cadastrar afiliados

```bash
docker compose exec app node criar-usuario.js \
  --email ana@exemplo.com --nome "Ana Ribeiro" --senha "senha-forte-da-ana" \
  --perfil @casa.garimpada --nicho "Casa e decoração" \
  --grupo-link https://chat.whatsapp.com/SEU-CONVITE \
  --instagram https://instagram.com/casa.garimpada \
  --instancia ana --grupo-id 120363000000000000@g.us \
  --coleta "organizador casa" --status ativo --meta 4000
```

Rodar de novo com o mesmo e-mail **atualiza** o cadastro (só os campos informados). `--papel admin` cria outro admin.

- `--instancia`: nome da instância do número na Evolution API.
- `--grupo-id`: JID do grupo. Pegue com `GET /group/fetchAllGroups/{instancia}?getParticipants=false` na Evolution.
- `--coleta`: termo de busca usado pela coleta automática de produtos.

## 3. Importar os workflows no n8n

No n8n: **Workflows → Import from file**, um por vez, da pasta `n8n/`. Em **cada** workflow, abra o nó **Config** e preencha `APP_URL`, `TOKEN` (igual ao `WEBHOOK_TOKEN` do `.env`), `EVOLUTION_URL` e `EVOLUTION_KEY`. Depois ative.

| Workflow | Quando roda | O que faz |
|---|---|---|
| 01 ZernFlow → funil | a cada DM enviada | soma comentários e DMs no funil do dia |
| 02 Disparo no grupo | 9h, 12h, 15h, 18h, 21h | envia até 2 ofertas aprovadas por horário, 45 s entre envios |
| 03 Entradas no grupo | a cada entrada/saída | soma entradas no funil e atualiza membros |
| 04 Contagem de membros | 23h50 | corrige o total exato de membros |
| 05 Coleta da pauta | 6h | busca ofertas na Shopee e monta a pauta de amanhã |

O workflow 05 precisa da variável `NODE_FUNCTION_ALLOW_BUILTIN=crypto` no container do n8n e do App ID/Secret da **Shopee Affiliate Open API** (peça acesso no painel de afiliados). Sem isso, deixe-o desativado e mande a pauta por outro meio para `POST /api/webhooks/pauta`.

## 4. Ligar o ZernFlow

Na automação de comentário → DM de cada afiliado:

1. **Link da DM:** use `https://garimpo.seudominio.com.br/g/casa.garimpada`. O app conta o clique no funil e redireciona para o convite do grupo (prévias de link não contam).
2. **Webhook:** depois do envio da DM, adicione uma ação de webhook para a *Production URL* do workflow 01, com `?perfil=casa.garimpada&evento=comentario_dm` no fim.

O **alcance do post** não vem do ZernFlow. Ele aparece como "não informado" até você mandar o número para o webhook de funil (`definir: { alcance }`), por exemplo com um workflow que lê os Insights da Graph API.

## 5. Ligar a Evolution API

Em cada instância, configure o webhook para a *Production URL* do workflow 03 com o evento `GROUP_PARTICIPANTS_UPDATE`.

**Risco:** a Evolution conecta o número como WhatsApp Web, fora da API oficial. Use um número dedicado ao grupo, mantenha poucas ofertas por dia e não dispare para contatos frios.

## 6. Comissões

Continuam por **CSV** na tela Conta → Importar (colunas `data;plataforma;valor;status;produto`). O app mostra a prévia, valida e só grava as linhas certas. Se o relatório da Shopee vier com outros nomes de coluna, renomeie no cabeçalho antes de importar.

## Tela cheia e app na tela inicial

- **Computador:** o app ocupa a tela toda, com menu lateral. O botão de quatro cantos, no alto, liga e desliga a tela cheia.
- **Android (Chrome):** menu ⋮ → **Instalar app** ou **Adicionar à tela inicial**. O app abre em tela cheia, sem a barra do navegador.
- **iPhone (Safari):** botão Compartilhar → **Adicionar à Tela de Início**. O app abre sem a barra do Safari. O iPhone não permite tela cheia dentro do navegador, só pelo app instalado.

Isso só funciona com o app no seu domínio, com HTTPS.

## Rotas da API

Todas as rotas de webhook e do n8n exigem o cabeçalho `X-Garimpo-Token: <WEBHOOK_TOKEN>`.

| Rota | Uso |
|---|---|
| `POST /api/webhooks/funil` | `{perfil \| afiliado_id, data?, somar?: {comentarios, dms, cliques}, definir?: {alcance}}` |
| `POST /api/webhooks/grupo` | `{grupo_id, entraram, sairam}` |
| `POST /api/webhooks/membros` | `{afiliado_id, membros}` |
| `POST /api/webhooks/pauta` | `{afiliado_id, data?, itens: [{titulo, preco, nota, foto, link, plataforma}]}`. Recusa se a pauta já foi aprovada |
| `POST /api/webhooks/cliques` | `{afiliado_id, data, cliques, pedidos}` (relatório diário, se automatizar) |
| `GET /api/n8n/afiliados` | afiliados com instância, grupo e termo de coleta |
| `GET /api/n8n/disparos?limite=2` | próximas ofertas aprovadas de hoje ainda não enviadas, com legenda pronta |
| `POST /api/n8n/disparos/:id/enviado` | marca a oferta como enviada |
| `GET /g/:perfil` | link do grupo com contagem de cliques |

## Segurança

- Senhas guardadas com bcrypt. O app nunca pede senha de Instagram, Shopee ou Mercado Livre.
- Sessão em cookie `httpOnly` assinado, 30 dias. Limite de 10 tentativas de login a cada 15 min por IP.
- Toda rota de afiliado filtra pelo usuário logado; rotas de admin exigem papel admin.
- Backup do banco: `docker compose exec db pg_dump -U garimpo garimpo > backup.sql`
