import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

// Real HTTP concurrency: 100 k6 VUs, each asks the lightweight simulator to
// model 10 virtual booking clients. Keep the public demo run small and bounded.
export const apiLatency = new Trend('resilience_api_latency', true);

export const options = {
  scenarios: {
    api_spike: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '2s', target: 20 },
        { duration: '3s', target: 100 },
        { duration: '8s', target: 100 },
        { duration: '2s', target: 0 },
      ],
      gracefulRampDown: '2s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.02'],
    http_req_duration: ['p(95)<3000'],
    resilience_api_latency: ['p(95)<3000'],
  },
};

const baseUrl = __ENV.BASE_URL || 'http://127.0.0.1:8000';
const params = {
  clients: 10,
  capacity: 10,
  base_latency_ms: 15,
  chaos_delay_ms: 250,
  inject_429: false,
  rate_limit_enabled: true,
  rate_limit: 90,
  burst_capacity: 10,
  auto_retry_enabled: true,
  max_retries: 1,
  base_backoff_ms: 50,
  max_backoff_ms: 250,
  timeout_ms: 500,
  idempotency_enabled: true,
  duplicate_percent: 0,
  optimistic_lock: true,
  graceful_degradation: true,
  heavy_slots: 8,
};

export default function () {
  const response = http.post(`${baseUrl}/api/experiments/run`, JSON.stringify(params), {
    headers: {
      'Content-Type': 'application/json',
      'X-Lab-Session': 'k6-local-ci-loadtest-session',
    },
    tags: { scenario: '100-vu-spike' },
    timeout: '10s',
  });
  apiLatency.add(response.timings.duration);
  check(response, {
    'experiment accepted': r => r.status === 200,
    'response contains p95': r => r.status === 200 && typeof r.json('p95_ms') === 'number',
  });
  sleep(0.25);
}
