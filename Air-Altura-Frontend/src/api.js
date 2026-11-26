import axios from 'axios';

// All requests go through the API Gateway.
// VITE_API_URL is set at build time on the hosting platform (e.g. Railway/Render).
// Falls back to relative path in dev so the Vite proxy handles it transparently.
function resolveApiBaseUrl() {
  const configured = import.meta.env.VITE_API_URL?.trim();
  if (!configured) return '/api/v1';

  const normalized = configured.replace(/\/+$/, '');
  return normalized.endsWith('/api/v1') ? normalized : `${normalized}/api/v1`;
}

const api = axios.create({
  baseURL: resolveApiBaseUrl(),
});

// Attach JWT from localStorage to every request automatically
api.interceptors.request.use(config => {
  const token = localStorage.getItem('aa_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// If any protected request returns 401, the token is expired or invalidated.
// Clear the session and redirect to login — avoids the user being stuck
// appearing logged-in while every API call silently fails.
api.interceptors.response.use(
  response => response,
  error => {
    const is401 = error.response?.status === 401;
    const isAuthRoute = error.config?.url?.startsWith('/auth');
    if (is401 && !isAuthRoute) {
      localStorage.removeItem('aa_token');
      localStorage.removeItem('aa_userId');
      window.location.href = '/auth';
    }
    return Promise.reject(error);
  }
);

export default api;

/*
 * apiErrorMessage
 * The message to show for a failed request: the server's explanation when it gave one, and the
 * request's reference ID, so a customer can quote it to support and support can trace it
 * (scripts/diagnose.sh --trace <id>).
 */
export function apiErrorMessage(err, fallback) {
  const data = err?.response?.data;
  const explanation = data?.error?.explanation
    || (data?.message && data.message !== 'Something went wrong' ? data.message : null);
  const message = (Array.isArray(explanation) ? explanation.join(', ') : explanation) || fallback;
  const requestId = err?.response?.headers?.['x-request-id'];
  return requestId ? `${message} (Reference: ${requestId})` : message;
}

/*
 * newIdempotencyKey
 * A random UUID for the Idempotency-Key header. crypto.randomUUID only exists on secure pages
 * (HTTPS or localhost), so on a plain-HTTP deployment the UUID is built from getRandomValues,
 * which every page has.
 */
export function newIdempotencyKey() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
