// Thin fetch wrapper. Throws Error with .message/.code/.status/.data set
// from the { ok:false, error:{code,message} } contract on failure.

export async function apiRequest(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    const error = new Error(err && err.message ? String(err.message) : 'Network request failed.');
    error.code = 'NETWORK_ERROR';
    error.status = 0;
    throw error;
  }

  let data = null;
  const text = await response.text().catch(() => '');
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { text };
    }
  }

  if (!response.ok || (data && data.ok === false && response.status >= 400)) {
    const serverError = data && data.error ? data.error : {};
    const error = new Error(
      serverError.message
        || (data && data.message)
        || `Request failed (${response.status}).`,
    );
    error.code = serverError.code || 'REQUEST_FAILED';
    error.status = response.status;
    error.data = data;
    throw error;
  }
  // Bodies with ok:false on a 2xx (e.g. command service validation) are
  // treated as errors by callers that check .ok; normalize here only for
  // error payloads so bootstrap/chat callers stay simple. Command flow
  // checks res.ok itself before this point would matter, so keep data.
  return data ?? {};
}

export function apiGet(path) {
  return apiRequest(path, { method: 'GET' });
}

export function apiPost(path, body) {
  return apiRequest(path, { method: 'POST', body: body ?? {} });
}

export function errorMessage(err, fallback = 'Something went wrong.') {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return fallback;
}

export function buildQuery(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}
