# Praxis Diary — Backend

API RESTful segura e observável para uma plataforma SaaS de agendamento e gestão de clientes.

Este repositório é o backend desenvolvido como parte do Trabalho de Conclusão de Curso **"API Segura com Observabilidade e Boas Práticas de Mercado - Praxis Diary"**, com foco em autenticação/autorização e observabilidade (logs estruturados, métricas e dashboards).

## Stack

- **Node.js** + **TypeScript**
- **NestJS** — framework da API
- **PostgreSQL** — banco de dados
- **Prisma** — ORM / migrations
- **Redis** — storage compartilhado do rate limiting
- **Docker Compose** — ambiente local (Postgres, Redis, Prometheus, Grafana)
- **pino** — logs estruturados
- **Prometheus** + **Grafana** — métricas e dashboards
- Swagger/OpenAPI — documentação da API _(planejado)_

## Status do projeto

- [x] Fundação do projeto (NestJS, Git, Docker Compose)
- [x] Modelagem inicial de dados
- [x] Autenticação (JWT + refresh token)
- [x] Autorização (RBAC)
- [x] Regras de negócio core (agendamento, clientes, disponibilidade) — ver [ADR 0005](docs/decisions/0005-dominio-de-agendamento.md)
- [x] Segurança de API (rate limiting, helmet, validação de input, CORS)
- [x] Observabilidade (logs estruturados, métricas Prometheus) — ver [ADR 0007](docs/decisions/0007-observabilidade.md) e [OBSERVABILITY.md](OBSERVABILITY.md)
- [x] Dashboards (Grafana)
- [ ] Documentação (OpenAPI/Swagger)
- [ ] Testes (unit, integração, e2e)

As decisões arquiteturais tomadas ao longo do projeto — e o porquê de cada uma — estão documentadas em [`docs/decisions/`](docs/decisions/).

## Pré-requisitos

- Node.js 22.12+ ou 24+ (ver `engines` no `package.json`). Node 22.0–22.11 não é suportado pelo `@nestjs/throttler`, pelo Prisma e pelo `nestjs-pino`. O Node 20 não é suportado: chegou ao fim de vida em abril de 2026 e não recebe mais correções de segurança.
- npm
- Docker (usado aqui via [OrbStack](https://orbstack.dev/), mas Docker Desktop também funciona)

## Como rodar localmente

1. Clone o repositório e instale as dependências:

   ```bash
   npm install
   ```

2. Copie o arquivo de variáveis de ambiente de exemplo:

   ```bash
   cp .env.example .env
   ```

   Por padrão, o Postgres do projeto sobe na porta `5433` (não `5432`), para não conflitar com outras instâncias de Postgres que você já tenha rodando localmente. O Redis sobe na `6379` por padrão — ajuste `REDIS_PORT`/`REDIS_URL` no `.env` se essa porta já estiver em uso.

3. Suba o banco de dados, o Redis, o Prometheus e o Grafana:

   ```bash
   docker compose up -d
   ```

   O Grafana fica em http://localhost:3001 (`admin`/`admin`) e o Prometheus em http://localhost:9090 — ver [OBSERVABILITY.md](OBSERVABILITY.md).

4. Aplique as migrations do Prisma (cria as tabelas no banco):

   ```bash
   npx prisma migrate dev
   ```

5. Rode a API em modo desenvolvimento (watch mode):

   ```bash
   npm run start:dev
   ```

## Scripts disponíveis

```bash
npm run start        # inicia a API
npm run start:dev    # inicia em modo watch (recarrega a cada mudança)
npm run start:prod   # inicia a build de produção (requer `npm run build` antes)
npm run build        # compila o TypeScript

npm run lint          # lint com auto-fix
npm run format        # formata o código com Prettier

npm run test          # testes unitários
npm run test:e2e      # testes end-to-end
npm run test:cov      # testes com relatório de cobertura

npm run test:load       # teste de carga do RNF04 com k6 (via Docker) — ver OBSERVABILITY.md
npm run test:scenarios  # cenários de segurança e regras de negócio para o dashboard
```

Comandos úteis do Prisma:

```bash
npx prisma studio       # interface visual para inspecionar os dados
npx prisma migrate dev  # cria e aplica uma nova migration a partir de mudanças no schema
npx prisma format       # formata prisma/schema.prisma
npx prisma validate     # valida o schema sem acessar o banco
```

## Estrutura do projeto

```
src/                  # código-fonte da aplicação (módulos NestJS)
prisma/
  schema.prisma        # modelo de dados
  migrations/           # histórico de migrations do banco
docs/
  decisions/            # ADRs — decisões arquiteturais e o porquê de cada uma
load-tests/             # teste de carga (k6) e cenários que alimentam o dashboard
observability/
  prometheus/           # configuração de scrape do Prometheus
  grafana/              # datasource e dashboards provisionados
docker-compose.yml      # ambiente local (Postgres, Redis, Prometheus, Grafana)
OBSERVABILITY.md        # guia de logs, métricas e dashboards
```
© 2026 Iasmim Vieira de Oliveira. Todos os direitos reservados. Este código não possui licença de uso livre.
