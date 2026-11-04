// Cenários de segurança e de regras de negócio, para gerar dados nos painéis
// "Respostas por status", "Logins" e "Regras de negócio bloqueando
// operações". Ver OBSERVABILITY.md, seção "Gerando evidências para o TCC".
//
// Rodar com a API no limite de rate padrão (sem THROTTLE_LIMIT):
//   ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run test:scenarios
//
// Cada rodada provoca: 401 (sem token / token inválido), 403 (USER em rota
// de ADMIN), 400 (payload inválido), 404, 409 RN01 (conflito ao criar e ao
// reagendar), 409 RN04 (cancelar com menos de 60 min) e força bruta no
// login (falhas e depois 429). As rodadas se repetem com intervalo porque o
// Prometheus coleta a cada 15 s: eventos espalhados no tempo viram curvas
// no gráfico, e não um único ponto.
//
// Cria dados marcados com [cenários] no banco local.

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const ROUNDS = Number(process.env.ROUNDS ?? 6);
const INTERVAL_MS = Number(process.env.INTERVAL_SECONDS ?? 20) * 1000;
const BRUTE_FORCE_ATTEMPTS = Number(process.env.BRUTE_FORCE_ATTEMPTS ?? 3);

const SCENARIO_USER = {
  name: '[cenários] Usuário comum',
  email: 'cenarios@praxis.test',
  password: 'CenariosSenha123!',
};

const MINUTE = 60_000;
const statusCount = new Map();

async function call(method, path, { token, body, expect } = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;

  statusCount.set(res.status, (statusCount.get(res.status) ?? 0) + 1);
  if (expect && !expect.includes(res.status)) {
    console.warn(
      `  ! ${method} ${path} → ${res.status} (esperado ${expect.join('/')})`,
      data?.message ?? '',
    );
  }
  return { status: res.status, data };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Encontra o primeiro minuto livre em [from, to) para um serviço de 1 min,
// olhando os agendamentos que já existem (inclusive de execuções anteriores)
// e os que esta execução já reservou.
const reserved = [];
async function findFreeMinute(token, from, to) {
  const { data } = await call(
    'GET',
    `/appointments?from=${from.toISOString()}&to=${to.toISOString()}`,
    { token, expect: [200] },
  );
  const busy = [
    ...data
      .filter((a) => a.status === 'SCHEDULED')
      .map((a) => [new Date(a.startsAt).getTime(), new Date(a.endsAt).getTime()]),
    ...reserved,
  ];

  const first = Math.ceil(from.getTime() / MINUTE) * MINUTE;
  for (let start = first; start + MINUTE <= to.getTime(); start += MINUTE) {
    const end = start + MINUTE;
    if (!busy.some(([s, e]) => start < e && end > s)) {
      reserved.push([start, end]);
      return new Date(start).toISOString();
    }
  }
  throw new Error('Nenhum minuto livre na janela; aumente a janela.');
}

async function setup() {
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    throw new Error('Defina ADMIN_EMAIL e ADMIN_PASSWORD (um ADMIN existente).');
  }

  const admin = await call('POST', '/auth/login', {
    body: { email: adminEmail, password: adminPassword },
    expect: [200],
  });
  if (admin.status !== 200) throw new Error('Login do admin falhou.');
  const adminToken = admin.data.accessToken;

  // Usuário comum fixo: cadastra na primeira execução, faz login nas outras.
  // O segundo register sempre devolve 409 (e-mail já cadastrado).
  let user = await call('POST', '/auth/register', {
    body: SCENARIO_USER,
    expect: [201, 409],
  });
  await call('POST', '/auth/register', { body: SCENARIO_USER, expect: [409] });
  if (user.status !== 201) {
    user = await call('POST', '/auth/login', {
      body: { email: SCENARIO_USER.email, password: SCENARIO_USER.password },
      expect: [200],
    });
  }
  const userToken = user.data.accessToken;

  // Serviço de 1 minuto: muitos agendamentos cabem na janela de 60 min da
  // RN04 sem se sobrepor entre si.
  const services = await call('GET', '/services', {
    token: adminToken,
    expect: [200],
  });
  let service = services.data.find((s) => s.name === '[cenários] Atendimento rápido');
  if (!service) {
    service = (
      await call('POST', '/services', {
        token: adminToken,
        body: { name: '[cenários] Atendimento rápido', durationMinutes: 1 },
        expect: [201],
      })
    ).data;
  }

  const clients = await call('GET', '/clients', { token: userToken, expect: [200] });
  let client = clients.data.find((c) => c.name === '[cenários] Cliente');
  if (!client) {
    client = (
      await call('POST', '/clients', {
        token: userToken,
        body: { name: '[cenários] Cliente' },
        expect: [201],
      })
    ).data;
  }

  return { userToken, serviceId: service.id, clientId: client.id };
}

async function round(n, { userToken, serviceId, clientId }) {
  const appointment = (startsAt) => ({ clientId, serviceId, startsAt });

  // Autenticação e RBAC
  await call('GET', '/appointments', { expect: [401] });
  await call('GET', '/appointments', { token: 'token.invalido.aqui', expect: [401] });
  await call('GET', '/users', { token: userToken, expect: [403] });
  await call('POST', '/services', {
    token: userToken,
    body: { name: '[cenários] Não deveria existir', durationMinutes: 10 },
    expect: [403],
  });

  // Validação e recurso inexistente
  await call('POST', '/clients', {
    token: userToken,
    body: { name: 'x', email: 'nao-e-email' },
    expect: [400],
  });
  await call('GET', `/clients/${crypto.randomUUID()}`, {
    token: userToken,
    expect: [404],
  });

  // RN01: conflito ao criar e ao reagendar, num dia distante (sem colidir
  // com a agenda real nem com a janela da RN04).
  const farFrom = new Date(Date.now() + 365 * 24 * 60 * MINUTE);
  const farTo = new Date(farFrom.getTime() + 24 * 60 * MINUTE);
  const taken = await findFreeMinute(userToken, farFrom, farTo);
  await call('POST', '/appointments', {
    token: userToken,
    body: appointment(taken),
    expect: [201],
  });
  await call('POST', '/appointments', {
    token: userToken,
    body: appointment(taken),
    expect: [409],
  });
  const other = await call('POST', '/appointments', {
    token: userToken,
    body: appointment(await findFreeMinute(userToken, farFrom, farTo)),
    expect: [201],
  });
  if (other.data?.id) {
    await call('PATCH', `/appointments/${other.data.id}`, {
      token: userToken,
      body: { startsAt: taken },
      expect: [409],
    });
  }

  // RN04: agendamento que começa daqui a 5–55 min não pode ser cancelado.
  const soonFrom = new Date(Date.now() + 5 * MINUTE);
  const soonTo = new Date(Date.now() + 55 * MINUTE);
  const soon = await call('POST', '/appointments', {
    token: userToken,
    body: appointment(await findFreeMinute(userToken, soonFrom, soonTo)),
    expect: [201],
  });
  if (soon.data?.id) {
    await call('POST', `/appointments/${soon.data.id}/cancel`, {
      token: userToken,
      expect: [409],
    });
  }

  // Força bruta: senha errada repetida. Até 5/min por IP chegam ao
  // AuthService (401, contadas como falha); daí em diante o rate limit
  // responde 429 sem nem verificar a senha.
  for (let i = 0; i < BRUTE_FORCE_ATTEMPTS; i++) {
    await call('POST', '/auth/login', {
      body: { email: SCENARIO_USER.email, password: `errada-${n}-${i}` },
      expect: [401, 429],
    });
  }
}

const startedAt = new Date();
console.log(`Início: ${startedAt.toLocaleString('pt-BR')} — ${ROUNDS} rodadas a cada ${INTERVAL_MS / 1000}s`);

const context = await setup();
for (let n = 1; n <= ROUNDS; n++) {
  console.log(`Rodada ${n}/${ROUNDS}`);
  await round(n, context);
  if (n < ROUNDS) await sleep(INTERVAL_MS);
}

const finishedAt = new Date();
console.log(`Fim: ${finishedAt.toLocaleString('pt-BR')}`);
console.log('\nRespostas por status nesta execução:');
console.table(
  Object.fromEntries([...statusCount.entries()].sort(([a], [b]) => a - b)),
);
console.log(
  'Aguarde ~30 s (dois scrapes do Prometheus) antes de capturar o dashboard, ' +
    'com o intervalo de tempo cobrindo o início e o fim acima.',
);
