# Observabilidade

Este documento explica como a observabilidade da API funciona na prática: o que foi implementado, como subir o ambiente, como verificar cada parte e onde mexer para estender. O **porquê** de cada escolha está na [ADR 0007](docs/decisions/0007-observabilidade.md).

A API cobre os três requisitos do TCC:

| Requisito | O que entrega | Onde ver |
|---|---|---|
| **RNF08** — logs estruturados | Um log JSON por requisição, mais logs de eventos de negócio, todos correlacionados por `X-Request-Id` | stdout da API |
| **RNF09** — métricas Prometheus | Endpoint `GET /metrics` com latência, volume, erros, métricas de negócio e saúde do processo | http://localhost:9090 |
| **RNF10** — dashboards Grafana | Dashboard "Praxis Diary — API", provisionado automaticamente | http://localhost:3001 |

## Como subir

```bash
docker compose up -d     # Postgres, Redis, Prometheus e Grafana
npm run start:dev        # a API, no host, na porta 3000
```

- **Grafana:** http://localhost:3001 (usuário `admin`, senha `admin`, ou os valores de `GRAFANA_ADMIN_*` no `.env`). O dashboard fica em **Dashboards → Praxis Diary → Praxis Diary — API**.
- **Prometheus:** http://localhost:9090. Em **Status → Targets**, o alvo `praxis-diary-api` deve aparecer como `UP`.

O Prometheus só enxerga a API se ela estiver rodando na porta configurada em `observability/prometheus/prometheus.yml` (3000 por padrão).

---

## 1. Logs estruturados (RNF08)

### O que é logado

**Toda requisição**, ao terminar, gera uma linha com método, URL, status, tempo de resposta (`responseTime`, em ms), `req.id` e, se autenticada, `userId`. O nível segue o status:

| Status | Nível |
|---|---|
| 2xx / 3xx | `info` (30) |
| 4xx | `warn` (40) |
| 5xx ou exceção | `error` (50) |

**Eventos de negócio**, registrados nos services:

| Evento (`msg`) | Nível | Campos | Onde |
|---|---|---|---|
| `user registered` | info | `userId`, `role` | `AuthService` |
| `login succeeded` | info | `userId` | `AuthService` |
| `login failed` | warn | `reason` (`unknown_email` / `invalid_password`), `userId` quando existe | `AuthService` |
| `appointment created` | info | `appointmentId`, `serviceId`, `clientId`, `startsAt` | `AppointmentsService` |
| `appointment updated` | info | `appointmentId`, `rescheduled`, `startsAt` | `AppointmentsService` |
| `appointment cancelled` | info | `appointmentId` | `AppointmentsService` |
| `appointment conflict` | warn | `operation`, `detectedBy` (`precheck` / `constraint`), `startsAt`, `endsAt` | `AppointmentsService` |
| `appointment cancellation rejected` | warn | `reason`, `appointmentId`, `minutesUntilStart` | `AppointmentsService` |

O motivo da falha de login aparece **só no log**. Para o cliente a resposta é sempre "Credenciais inválidas", para não revelar quais e-mails estão cadastrados.

### Correlação: `X-Request-Id`

- Cada requisição recebe um id. Ele aparece no `req.id` de **todas** as linhas dela (a da requisição e as de negócio) e volta no header `X-Request-Id` da resposta.
- Se a requisição já chegar com esse header, o id é reaproveitado, mas só se tiver até 64 caracteres e contiver apenas letras, números, `_` ou `-`. Caso contrário, gera-se um UUID novo.
- Na prática: quando um usuário relatar um erro, o `X-Request-Id` da resposta leva direto a todas as linhas de log daquela operação.

Os logs de negócio herdam o `req.id` sem nenhum código extra. O `nestjs-pino` guarda a requisição atual em `AsyncLocalStorage`, e o `Logger` do Nest usado nos services é roteado para o pino.

### Dados sensíveis (RNF03)

- `Authorization` (access token) e `Cookie` aparecem como `[REDACTED]`.
- O **corpo da requisição não é logado**, então senha, refresh token e dados de clientes nunca chegam ao log. Se um dia for preciso logar o body, os campos sensíveis **têm** que entrar na lista de `redact` antes.
- Logs de negócio usam **ids, nunca e-mail** (dado pessoal, LGPD).
- Do lado da resposta, só o `statusCode` é logado. Os headers são sempre os mesmos do helmet e só incham a linha.
- O scrape do Prometheus em `/metrics` (a cada 15s) **não** gera log, para não poluir.

### Formato por ambiente

| `NODE_ENV` | Formato | Nível padrão |
|---|---|---|
| `production` | JSON puro, uma linha por evento | `info` |
| `development` (ou ausente) | Colorido e legível (`pino-pretty`) | `debug` |
| `test` | Nada é impresso (`silent`) | — |

`LOG_LEVEL` sobrescreve o padrão (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`). Vazio significa "usar o padrão do ambiente".

### Exemplo

Login com senha errada. As duas linhas compartilham o mesmo `req.id`; o trecho foi encurtado:

```
WARN: login failed {"req":{"id":"239e6a47-…","method":"POST","url":"/auth/login"},"context":"AuthService","reason":"invalid_password","userId":"523f5f0e-…"}
WARN: request completed {"req":{"id":"239e6a47-…","method":"POST","url":"/auth/login"},"res":{"statusCode":401},"responseTime":35}
```

---

## 2. Métricas (RNF09)

### O que é exposto em `GET /metrics`

**HTTP:**

| Métrica | Tipo | Labels | Para quê |
|---|---|---|---|
| `http_request_duration_seconds` | histograma | `method`, `route`, `status_code` | Volume (req/s), latência (p95) e taxa de erros |

Os buckets incluem `0.5` de propósito: é o limite do **RNF04** (< 500 ms). A fração de requisições dentro dele sai direto do histograma.

**Negócio:**

| Métrica | Labels | Significado |
|---|---|---|
| `auth_login_attempts_total` | `result` (`success` / `failure`) | Tentativas de login; um pico de `failure` pode indicar força bruta |
| `appointments_created_total` | — | Agendamentos criados |
| `appointments_updated_total` | `rescheduled` (`true` / `false`) | Edições; `true` quando mudou horário ou serviço |
| `appointments_cancelled_total` | — | Cancelamentos |
| `appointment_conflicts_total` | `operation` (`create` / `update`) | Operações bloqueadas pela RN01 (conflito de horário) |
| `appointment_cancellations_rejected_total` | — | Cancelamentos recusados pela RN04 (antecedência mínima) |

**Processo Node.js** (métricas padrão do `prom-client`): `process_cpu_*`, `process_resident_memory_bytes`, `nodejs_heap_*`, `nodejs_eventloop_lag_*`, `nodejs_gc_*` etc.

Os contadores de negócio nascem **em 0 para todos os valores de label conhecidos** (`success`/`failure`, `create`/`update`, `true`/`false`). É a prática recomendada do Prometheus: uma série que só nasce no primeiro evento tem esse primeiro incremento invisível para o `increase()`/`rate()`, porque não há amostra anterior para comparar.

### Rótulo `route`: template, não URL

O label `route` usa o **template da rota** (`/appointments/:id`), nunca a URL real (`/appointments/0b7e2c3a-…`). Com o UUID no label, cada agendamento criaria uma série nova no Prometheus, a chamada *explosão de cardinalidade*, que degrada o Prometheus até ele parar. Requisições sem rota (404) caem todas em `route="unmatched"`.

### Medição em middleware

A latência é medida num middleware (`src/metrics/http-metrics.middleware.ts`), não num interceptor. Interceptors rodam **depois** dos guards, então respostas 401 (token inválido) e 429 (rate limit) ficariam de fora, e esses são sinais de segurança que queremos ver.

### Proteger o `/metrics`

- Sem `METRICS_TOKEN`, o endpoint fica aberto em dev.
- Em produção (`NODE_ENV=production`), a API **não sobe** sem `METRICS_TOKEN`: as métricas revelariam rotas, volume e saúde da API. O erro na inicialização é `METRICS_TOKEN é obrigatório em produção`.
- Com `METRICS_TOKEN` definido, ele exige `Authorization: Bearer <token>`.
- Para o Prometheus enviar o token:
  1. Gere um valor (`openssl rand -hex 32`) e coloque em `METRICS_TOKEN` no `.env` da API.
  2. Salve o mesmo valor num arquivo (por exemplo, `observability/prometheus/metrics_token`). **Não** versione esse arquivo.
  3. Monte o arquivo no container do Prometheus, em `docker-compose.yml`:

     ```yaml
     - ./observability/prometheus/metrics_token:/etc/prometheus/metrics_token:ro
     ```

  4. Descomente o bloco `authorization` em `observability/prometheus/prometheus.yml`.

---

## 3. Dashboard (RNF10)

O datasource e o dashboard são carregados por **provisioning**: o Grafana já sobe configurado, sem nenhum clique.

| Arquivo | Papel |
|---|---|
| `observability/grafana/provisioning/datasources/prometheus.yml` | Datasource Prometheus (uid fixo `prometheus`) |
| `observability/grafana/provisioning/dashboards/dashboards.yml` | Diz ao Grafana para carregar os JSONs da pasta de dashboards |
| `observability/grafana/dashboards/praxis-diary-api.json` | O dashboard em si |

### Painéis

| Seção | Painéis |
|---|---|
| **Visão geral** | Requisições/s · Latência p95 (verde < 250 ms, laranja < 500 ms, vermelho ≥ 500 ms) · Fração dentro do RNF04 · Taxa de erros 5xx |
| **HTTP** | Requisições/s por rota · Latência p95 por rota (linha em 500 ms; legenda com média e máximo) · Respostas por status (barras empilhadas, cor fixa por status, total na legenda) · Logins (sucesso, falha e bloqueadas pelo rate limit) |
| **Negócio** | Agendamentos criados/editados/cancelados · Regras de negócio bloqueando operações (RN01 ao criar e ao reagendar, RN04) |
| **Processo Node.js** | Memória (RSS e heap) · Event loop lag p99 |

### Editar o dashboard

Dá para editar pela interface. Mas a **fonte da verdade é o JSON versionado**: depois de editar, use **Share → Export → Save to file**, substitua `praxis-diary-api.json` e faça commit. Do contrário, a mudança fica só no volume local do Grafana.

---

## Como verificar

Com tudo rodando (`docker compose up -d` e `npm run start:dev`):

```bash
# 1. Logs: header X-Request-Id na resposta e log WARN com status 401
curl -i http://localhost:3000/

# 2. Id próprio reaproveitado; Authorization aparece como [REDACTED] no log
curl -i http://localhost:3000/ -H 'X-Request-Id: teste-123' -H 'Authorization: Bearer abc'

# 3. Com um access token válido (POST /auth/login), o log mostra userId
curl -i http://localhost:3000/ -H 'Authorization: Bearer <token>'

# 4. Métricas: o histograma usa o template da rota
curl -s http://localhost:3000/metrics | grep http_request_duration_seconds_count

# 5. Prometheus coletando: deve listar a API com health "up"
curl -s http://localhost:9090/api/v1/targets | grep -o '"health":"[a-z]*"'
```

Depois, abra o dashboard no Grafana e gere tráfego (login, criar e cancelar agendamentos). Os painéis atualizam a cada 10s.

Para ver os logs no formato de produção (JSON puro):

```bash
npm run build
NODE_ENV=production METRICS_TOKEN=token-local node dist/src/main
```

O `METRICS_TOKEN` é necessário porque, em produção, a API não sobe sem ele.

Os testes e2e (`npm run test:e2e`) cobrem o `X-Request-Id`, o label `route` com template, o contador de login, a proteção por `METRICS_TOKEN` e a recusa de subir em produção sem o token.

---

## Gerando evidências para o TCC

Os painéis só valem como resultado se mostrarem dados de um cenário conhecido e descrito. Há dois roteiros prontos, em `load-tests/`:

| Roteiro | Comando | Gera dados para |
|---|---|---|
| Teste de carga do RNF04 (k6) | `npm run test:load` | Latência p95 por rota · Dentro do RNF04 (< 500 ms) |
| Cenários de segurança e regras de negócio | `npm run test:scenarios` | Respostas por status · Logins · Regras de negócio bloqueando operações |

**Rode um de cada vez, com a API reiniciada entre eles.** O teste de carga exige o rate limit desligado, e os cenários exigem o rate limit ligado.

Os dois precisam de um usuário **ADMIN** existente, informado por `ADMIN_EMAIL` e `ADMIN_PASSWORD`. Esse admin cria os dados de apoio (serviço e cliente marcados `[carga]` e `[cenários]`). Os dados ficam no banco local.

### Figura 1: RNF04, latência sob carga constante

1. Suba a API com o rate limit global desligado e logs só de aviso. Todo o tráfego do k6 sai de um único IP e bateria no limite de 100 req/min em segundos. Os logs de cada requisição no terminal também atrapalhariam a medição.

   ```bash
   npm run build
   THROTTLE_LIMIT=100000 LOG_LEVEL=warn node dist/src/main
   ```

2. Rode a carga. O padrão é 20 usuários virtuais por 5 minutos, e cada um repete um ciclo de leituras com 1 s de pausa:

   ```bash
   ADMIN_EMAIL=<email> ADMIN_PASSWORD=<senha> VUS=20 DURATION=5m npm run test:load
   ```

   O ciclo de leituras é:
   - `GET /appointments` da semana;
   - `GET /appointments/availability` de amanhã;
   - `GET /clients`;
   - `GET /services`.

   O k6 roda via Docker (`grafana/k6:1.3.0`), sem instalação. Ao final, ele imprime p95, p99, taxa de erro e total de requisições, e marca ✓/✗ nos limites `p(95)<500` e `taxa de erro < 1%`. **Anote esses números**: são os valores exatos para o texto.

3. No Grafana, ajuste o intervalo de tempo para **cobrir exatamente o teste** (seletor de tempo → "Absolute time range"). Capture o painel **Latência p95 por rota**, cuja legenda traz a média e o máximo de cada rota, e o cartão **Dentro do RNF04 (< 500 ms)**. Para exportar só um painel: menu do painel → **Share → Snapshot**, ou **Inspect → Panel JSON**, ou um print da tela com o painel em modo "View" (tecla `v`).

Modelo de legenda:

> Figura X — Latência p95 por rota durante teste de carga com k6 1.3.0: 20 usuários virtuais constantes por 5 minutos, cada um executando listagem de agendamentos da semana, consulta de disponibilidade, listagem de clientes e de serviços, com 1 s de pausa por ciclo (N requisições no total). Linha vermelha: limite de 500 ms do RNF04. p95 global medido pelo k6: N ms; taxa de erros: N%. Ambiente: API e banco em uma única máquina local (<processador, memória>), API em modo desenvolvimento com rate limit global desativado para o teste. Fonte: Autor (2026).

**Cite na legenda (ou no texto) que o rate limit global foi desativado durante a medição e explique o motivo** (todo o tráfego sai de um IP). É um parâmetro do cenário, não uma fraqueza da API. Os cenários de segurança da Figura 2 mostram o rate limit funcionando. O `THROTTLE_LIMIT` é ignorado com `NODE_ENV=production`.

### Figura 2: segurança, regras de negócio e rate limit

1. Reinicie a API **com o rate limit padrão** (sem `THROTTLE_LIMIT`):

   ```bash
   LOG_LEVEL=warn node dist/src/main     # ou npm run start:dev
   ```

2. Rode os cenários. O padrão é 6 rodadas, uma a cada 20 s (cerca de 2 minutos):

   ```bash
   ADMIN_EMAIL=<email> ADMIN_PASSWORD=<senha> npm run test:scenarios
   ```

   Cada rodada, executada como um usuário comum (`cenarios@praxis.test`, criado na primeira execução), provoca:

   | Cenário | Resposta esperada | Painel |
   |---|---|---|
   | Requisição sem token e com token inválido | 401 | Respostas por status |
   | USER acessando `GET /users` e `POST /services` | 403 (RBAC) | Respostas por status |
   | Cliente com nome curto e e-mail inválido | 400 (validação) | Respostas por status |
   | Cliente inexistente | 404 | Respostas por status |
   | Criar dois agendamentos no mesmo horário | 409, RN01 (create) | Respostas por status · Regras de negócio |
   | Reagendar um agendamento para um horário ocupado | 409, RN01 (update) | Respostas por status · Regras de negócio |
   | Cancelar um agendamento que começa em menos de 60 min | 409, RN04 | Respostas por status · Regras de negócio |
   | 3 logins com senha errada por rodada (força bruta) | 401 nos 5 primeiros por minuto, depois 429 | Logins · Respostas por status |
   | Cadastro com e-mail já existente (uma vez) | 409 | Respostas por status |

   O script imprime o início, o fim e uma **tabela com a contagem exata de cada status**. Use essa tabela para os números do texto.

3. Espere uns 30 s (dois scrapes do Prometheus). Ajuste o intervalo do Grafana para cobrir o início e o fim impressos e capture os painéis **Respostas por status**, **Logins** e **Regras de negócio bloqueando operações**.

Modelo de legenda:

> Figura Y — Respostas da API por código de status durante a execução de cenários de segurança e de regras de negócio (6 rodadas em 2 minutos): requisições sem token ou com token inválido (401), acesso de usuário comum a rotas administrativas (403), payloads inválidos (400), conflitos de horário e cancelamento fora do prazo (409) e tentativas repetidas de login com senha errada, barradas pelo rate limit de 5 tentativas por minuto (429). Fonte: Autor (2026).

> Figura Z — Tentativas de login durante um ataque simulado de força bruta: as falhas por credenciais inválidas cessam ao atingir o limite de 5 tentativas por minuto por IP, e as tentativas seguintes são bloqueadas pelo rate limit (429) antes de qualquer verificação de senha. Fonte: Autor (2026).

### Cuidados ao ler os números

- **Os valores do Prometheus são aproximados.** O `increase()` extrapola para a janela inteira, então 3 eventos podem aparecer como 3,1. Para números exatos, use o resumo do k6 e a tabela do script de cenários. Use o Grafana para mostrar a forma e o comportamento ao longo do tempo.
- **O primeiro evento de uma série nova não aparece no gráfico.** Isso acontece com uma combinação rota/status que ainda não existia, por exemplo o primeiro 429 desde que a API subiu. O Prometheus precisa de duas amostras para calcular um aumento. As rodadas repetidas do script existem por isso: da segunda em diante, tudo aparece. Se a API acabou de ser reiniciada, considere rodar os cenários duas vezes e capturar a segunda.
- **Grave o ambiente usado** (máquina, Node, modo dev ou build, `LOG_LEVEL`). Latência medida numa máquina local não é latência de produção, e a legenda deve dizer isso.

## Como estender

- **Nova regra de negócio:**
  1. Adicione um log com `this.logger.log/warn({ msg: '...', ...ids })` no service.
  2. Se fizer sentido acompanhar ao longo do tempo, crie um `Counter` em `src/metrics/metrics.service.ts` e incremente-o no mesmo ponto.
  3. Adicione o painel correspondente no dashboard.
- **Labels:** só valores de um conjunto pequeno e fixo (`result`, `operation`, `status_code`). Nunca ids, e-mails ou URLs.
- **Logs:** nunca e-mail, senha, token ou dado de cliente. Use ids.
