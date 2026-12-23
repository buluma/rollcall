'use strict';

const DEFAULT_ACCEPT = 'application/json, text/plain, */*';

function appendParams(urlString, params) {
  if (!params) return urlString;
  const url = new URL(urlString);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      url.searchParams.append(Array.isArray(value) ? `${key}[]` : key, String(item));
    }
  }
  return url.toString();
}

function parseBody(text) {
  if (!text) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function normalizeFetchError(error, timeout) {
  if (error?.name !== 'TimeoutError' && error?.name !== 'AbortError') return error;
  const normalized = new Error(`timeout of ${timeout}ms exceeded`, { cause: error });
  normalized.code = 'ECONNABORTED';
  return normalized;
}

async function request(method, urlString, data, options = {}) {
  const url = appendParams(urlString, options.params);
  const headers = new Headers(options.headers || {});
  if (!headers.has('accept')) headers.set('accept', DEFAULT_ACCEPT);

  let body;
  if (data !== undefined && data !== null) {
    const contentType = headers.get('content-type') || '';
    if (contentType.toLowerCase().includes('application/x-www-form-urlencoded')) {
      body =
        data instanceof URLSearchParams ? data.toString() : new URLSearchParams(data).toString();
    } else if (typeof data === 'string' || data instanceof URLSearchParams) {
      body = data.toString();
    } else {
      body = JSON.stringify(data);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
  }

  const timeout = Number(options.timeout) || 0;
  const fetchOptions = {
    method,
    headers,
    redirect: 'follow',
    // `timeout: false` turns off Bun's own 300 s idle limit, which would cut a
    // longer timeout short. Node ignores the option.
    ...(timeout > 0 ? { signal: AbortSignal.timeout(timeout), timeout: false } : {}),
    ...(body !== undefined ? { body } : {}),
  };

  let response;
  let responseText;
  try {
    response = await fetch(url, fetchOptions);
    responseText = await response.text();
  } catch (error) {
    throw normalizeFetchError(error, timeout);
  }

  const responseData = parseBody(responseText);
  const responseHeaders = Object.fromEntries(response.headers.entries());
  if (!response.ok) {
    const error = new Error(`Request failed with status code ${response.status}`);
    error.response = { status: response.status, data: responseData, headers: responseHeaders };
    error.config = options;
    throw error;
  }

  return {
    data: responseData,
    status: response.status,
    headers: responseHeaders,
    config: options,
    request: { responseURL: response.url || url },
  };
}

function get(url, options) {
  return request('GET', url, undefined, options);
}

function post(url, data, options) {
  return request('POST', url, data, options);
}

module.exports = { get, post, request, appendParams, parseBody };
