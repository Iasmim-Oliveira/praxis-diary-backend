// Teste de carga do RNF04 (< 500 ms em condições normais). Ver
// OBSERVABILITY.md, seção "Gerando evidências para o TCC".
//
// Carga constante: VUS usuários virtuais por DURATION, cada um repetindo as
// leituras de uso comum da agenda (listar a semana, consultar
// disponibilidade, listar clientes e serviços) com 1 s de pausa entre ciclos.
//
// Rodar com: npm run test:load (exige a API com THROTTLE_LIMIT alto).
import http from 'k6/http';
import { check, fail, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal:3000';
const VUS = Number(__ENV.VUS || 20);
const DURATION = __ENV.DURATION || '5m';

export const options = {
  scenarios: {
    carga_constante: {
      executor: 'constant-vus',
      vus: VUS,
      duration: DURATION,
    },
  },
  // O teste "passa" se cumprir o RNF04 e quase não tiver erros.
  thresholds: {
    http_req_duration: ['p(95)<500'],
    http_req_failed: ['rate<0.01'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const json = { 'Content-Type': 'application/json' };

function auth(token, name) {
  return { headers: { Authorization: `Bearer ${token}` }, tags: { name } };
}

// Roda uma vez antes da carga: login do admin e dados mínimos ([carga]).
export function setup() {
  const email = __ENV.ADMIN_EMAIL;
  const password = __ENV.ADMIN_PASSWORD;
  if (!email || !password) {
    fail('Defina ADMIN_EMAIL e ADMIN_PASSWORD (um usuário ADMIN existente).');
  }

  const login = http.post(
    `${BASE_URL}/auth/login`,
    JSON.stringify({ email, password }),
    { headers: json },
  );
  if (login.status !== 200) {
    fail(`Login do admin falhou: ${login.status} ${login.body}`);
  }
  const token = login.json('accessToken');
  const headers = { ...json, Authorization: `Bearer ${token}` };

  const services = http.get(`${BASE_URL}/services`, { headers }).json();
  let service = services.find((s) => s.name === '[carga] Consulta');
  if (!service) {
    service = http
      .post(
        `${BASE_URL}/services`,
        JSON.stringify({ name: '[carga] Consulta', durationMinutes: 30 }),
        { headers },
      )
      .json();
  }

  const clients = http.get(`${BASE_URL}/clients`, { headers }).json();
  if (!clients.some((c) => c.name === '[carga] Cliente')) {
    http.post(
      `${BASE_URL}/clients`,
      JSON.stringify({ name: '[carga] Cliente' }),
      { headers },
    );
  }

  return { token, serviceId: service.id };
}

export default function (data) {
  const now = new Date();
  const weekStart = new Date(now.getTime() - 3 * 86_400_000).toISOString();
  const weekEnd = new Date(now.getTime() + 4 * 86_400_000).toISOString();
  const tomorrow = new Date(now.getTime() + 86_400_000)
    .toISOString()
    .slice(0, 10);

  const responses = [
    http.get(
      `${BASE_URL}/appointments?from=${weekStart}&to=${weekEnd}`,
      auth(data.token, 'GET /appointments'),
    ),
    http.get(
      `${BASE_URL}/appointments/availability?serviceId=${data.serviceId}&date=${tomorrow}`,
      auth(data.token, 'GET /appointments/availability'),
    ),
    http.get(`${BASE_URL}/clients`, auth(data.token, 'GET /clients')),
    http.get(`${BASE_URL}/services`, auth(data.token, 'GET /services')),
  ];

  for (const res of responses) {
    check(res, { 'status 200': (r) => r.status === 200 });
  }

  sleep(1);
}
