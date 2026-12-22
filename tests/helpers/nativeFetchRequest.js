'use strict';

async function sendRequest(app, method, pathname, body, headers, files, cookieJar) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });

    const { port } = server.address();
    const hasBody = body !== undefined || files.length > 0;
    let requestBody;
    const requestHeaders = { ...headers };
    if (files.length > 0) {
      requestBody = new FormData();
      for (const { field, data, filename, value } of files) {
        if (value !== undefined) requestBody.append(field, value);
        else requestBody.append(field, new Blob([data]), filename);
      }
      delete requestHeaders['Content-Type'];
      delete requestHeaders['content-type'];
    } else if (body !== undefined) {
      requestBody = JSON.stringify(body);
      requestHeaders['Content-Type'] ??= 'application/json';
    }
    if (
      cookieJar?.size &&
      !Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'cookie')
    ) {
      requestHeaders.Cookie = [...cookieJar].map(([name, value]) => `${name}=${value}`).join('; ');
    }
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: requestHeaders,
      body: hasBody ? requestBody : undefined,
      redirect: 'manual',
    });
    const cookies = response.headers.getSetCookie?.() || [];
    for (const cookie of cookies) {
      const [pair] = cookie.split(';', 1);
      const separator = pair.indexOf('=');
      if (separator < 1) continue;
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(cookie)) cookieJar?.delete(name);
      else cookieJar?.set(name, value);
    }
    const text = await response.text();
    let parsedBody = text;
    if (response.headers.get('content-type')?.includes('application/json') && text) {
      try {
        parsedBody = JSON.parse(text);
      } catch {
        // Keep malformed JSON visible as text, matching the response body.
      }
    }

    const responseHeaders = Object.fromEntries(response.headers.entries());
    if (cookies.length) responseHeaders['set-cookie'] = cookies;
    return {
      status: response.status,
      body: parsedBody,
      text,
      headers: responseHeaders,
    };
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function makeRequest(app, cookieJar) {
  return Object.fromEntries(
    ['get', 'post', 'put', 'patch', 'delete'].map((method) => [
      method,
      (pathname) => {
        let body;
        const headers = {};
        const files = [];
        let pending;
        const execute = () =>
          (pending ??= sendRequest(
            app,
            method.toUpperCase(),
            pathname,
            body,
            headers,
            files,
            cookieJar,
          ));
        const chain = {
          send(value) {
            body = value;
            return chain;
          },
          set(name, value) {
            headers[name] = value;
            return chain;
          },
          attach(field, data, filename) {
            files.push({ field, data, filename });
            return chain;
          },
          field(field, value) {
            files.push({ field, value });
            return chain;
          },
          then(resolve, reject) {
            return execute().then(resolve, reject);
          },
          catch(reject) {
            return execute().catch(reject);
          },
        };
        return chain;
      },
    ]),
  );
}

function request(app) {
  return makeRequest(app, null);
}

request.agent = (app) => makeRequest(app, new Map());

module.exports = request;
