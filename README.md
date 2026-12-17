# Mandou Bem — CT Junior

Mural físico interativo de recados construídos sobre uma parede branca de chapisco, moldura de madeira, cortiça natural, papéis amarelos em pilhas (até 3 camadas visíveis com contagem real) e alfinetes coloridos.

## Stack e Arquitetura

- **Frontend:** Vite + TypeScript estrito (vanilla TS), `<dialog>` nativo, texturas SVG/CSS procedurais originais (sem fotos com marca d'água), suporte completo a teclado, toque, temas claro/escuro (afetando somente a interface — a parede branca de chapisco permanece invariante) e `prefers-reduced-motion` em CSS e JS em tempo real.
- **Backend:** Cloudflare Worker servindo os ativos estáticos (`./dist`) + API `/api/*`.
- **Banco de dados:** Cloudflare D1 (SQLite) para pilhas (`stacks`), recados (`notes`) e rate limiting na borda (`rate_limits`).
- **Armazenamento de imagens:** Filebase S3-compatible (bucket privado, **não** utiliza R2 nem Cloudflare Access), assinado no servidor com **AWS Signature Version 4 (Web Crypto API)** e servido via proxy autenticado (`/api/images/:filename`) com `Cache-Control: private, no-store`.

## Modo Demo Local vs. Produção (Fail-Closed)

| Ambiente | Comportamento |
| --- | --- |
| **Desenvolvimento local (`npm run dev`) sem Worker/D1** | Entra explicitamente em **Modo Demo Local** (`Demo local · salvo só neste navegador`), começando com o **mural vazio** (sem exemplos ilustrativos) e persistindo apenas os recados criados localmente no `localStorage`. Nunca afirma que um backend compartilhado está configurado. |
| **Desenvolvimento local com Worker + D1 (`wrangler dev`)** | Usa o banco D1 local (sem notas ilustrativas semeadas). |
| **Produção (`APP_ENV=production` ou omitido)** | **Fail-closed:** se o binding `DB` (D1) ou o segredo `TOKEN_PEPPER` (>= 16 caracteres, não placeholder) não estiverem configurados, todas as rotas de API retornam `503` (`BACKEND_UNCONFIGURED` / `PEPPER_UNCONFIGURED`) e a interface bloqueia mutações sem nunca cair silenciosamente em modo demo. Fallback local de pepper existe **apenas** quando `APP_ENV=development`. Se o Filebase S3 não estiver configurado, uploads de imagem retornam `503 MEDIA_UNCONFIGURED`. |

## Pré-requisitos e Scripts

```bash
npm install
npm run dev          # Frontend local (entra em Demo Local se /api/board não estiver ativo)
npm run typecheck    # Checagem estrita TypeScript (cliente + worker)
npm run lint         # ESLint estrito
npm run test         # Testes determinísticos (Vitest)
npm run build        # Build de produção em ./dist
```

## Configuração de Produção (Cloudflare Workers + D1 + Filebase S3)

> **Nota honesta sobre Filebase:** Planos, limites gratuitos ou exigência de cartão do Filebase variam conforme a política vigente do provedor; consulte diretamente o painel oficial da Filebase antes de provisionar.

1. **Crie o banco D1 no Cloudflare:**
   ```bash
   npx wrangler d1 create mandou-bem-db
   ```
   Copie o `database_id` gerado para `wrangler.toml` (substituindo `00000000-0000-0000-0000-000000000000`).

2. **Aplique a migração SQL:**
   ```bash
   # Local
   npm run cf:d1:migrate:local
   # Remoto (quando desejar publicar)
   npx wrangler d1 migrations apply mandou-bem-db --remote
   ```

3. **Crie um bucket privado no Filebase (S3-compatible):**
   - Configure o nome do bucket em `wrangler.toml` (`FILEBASE_BUCKET`) ou nas variáveis do ambiente.
   - Mantenha o bucket **privado** — o Worker faz upload e leitura via proxy autenticado com AWS SigV4 (`/api/images/:filename`), verificando existência ativa no D1 antes de devolver o arquivo.

4. **Configure os segredos no Worker (nunca versione credenciais):**
   ```bash
   npx wrangler secret put FILEBASE_ACCESS_KEY_ID
   npx wrangler secret put FILEBASE_SECRET_ACCESS_KEY
   npx wrangler secret put TOKEN_PEPPER
   # Opcional (moderação administrativa somente server-side):
   npx wrangler secret put ADMIN_SECRET
   ```
   Para desenvolvimento local com `wrangler dev`, copie `.dev.vars.example` para `.dev.vars` e preencha os valores localmente.

## Segurança e Invariantes Implementados

- **Autoria sem login (anonimato com prova de posse):** o navegador gera um token de alta entropia (256 bits) enviado via `X-MandouBem-Token`; o servidor armazena apenas `SHA-256(pepper + token)` no D1, nunca expõe o hash em respostas públicas e valida autoria tanto em `DELETE /api/notes/:id` quanto em `POST /api/notes/:id/undo`.
- **Proteção contra órfãos e SSRF:** o upload para o Filebase só ocorre após validação de texto, colisão/pilha no D1, magic bytes (JPEG/PNG/WebP/GIF), limite de 5 MB e dimensões máximas (8192px). Se a escrita no D1 falhar após o upload, o Worker executa remoção compensatória no Filebase; notas soft-deleted expiradas são purgadas em lotes limitados. Endpoints S3 aceitam apenas HTTPS em domínios oficiais `*.filebase.com`.
- **Limites de borda:** verificação de `Origin` contra CSRF em mutações, allowlist de métodos HTTP, teto de payload por streaming, rate limiting atômico no D1 (`rate_limits`) e renderização estritamente em texto puro (`textContent`, sem HTML em recados).
