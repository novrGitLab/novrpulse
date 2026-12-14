const BASE_URL = '/api';


/**
 * @param {string} path  path relative to BASE_URL, e.g. "/campaigns"
 * @param {{ method?: string, body?: any, query?: Record<string,string|number|boolean>, formData?: FormData, signal?: AbortSignal }} [opts]
 * @returns {Promise<any>}
 */
export async function api(path, { method = 'GET', body, query, formData, signal } = {}) {
  const url = new URL(`${BASE_URL}${path}`, window.location.origin);

  if (query) {
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    });
  }

  const headers = { Accept: 'application/json' };
  if (body && !formData) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, {
    method,
    headers,
    credentials: 'same-origin',
    body: formData ?? (body ? JSON.stringify(body) : undefined),
    signal,
  });

  const text = await res.text();

  // 204 No Content
  if (res.status === 204) return null;

  let data = null;
  try { data = text ? JSON.parse(text) : null; }
  catch {
    const error = new Error(res.ok ? 'The server returned an unexpected response. Refresh and try again.' : 'The server or proxy returned HTTP '+res.status+'. If a pass was running, check its results before retrying.');
    error.status = res.status;
    error.code = 'NON_JSON_RESPONSE';
    throw error;
  }

  if (!res.ok) {
    const message = data?.error?.message || data?.message || `Request failed (${res.status})`;

    const error = new Error(message);
    error.status = res.status;
    error.code = data?.error?.code;
    error.details = data?.error?.details;
    error.isOperational = Boolean(data?.error);

    // Expired or missing token — let the auth layer redirect to /login
    if (res.status === 401 && !path.startsWith('/auth/')) {
      window.dispatchEvent(new Event('pulse-session-expired'));
    }

    throw error;
  }

  return data;
}

export default api;
