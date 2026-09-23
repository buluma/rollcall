'use strict';

async function sendRequest(app, method, pathname, body, headers) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });

    const { port } = server.address();
    const hasBody = body !== undefined;
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: {
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: hasBody ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const text = await response.text();
    let parsedBody = text;
    if (response.headers.get('content-type')?.includes('application/json') && text) {
      try {
        parsedBody = JSON.parse(text);
      } catch {
        // Keep malformed JSON visible as text, matching the response body.
      }
    }

    return {
      status: response.status,
      body: parsedBody,
      text,
      headers: Object.fromEntries(response.headers.entries()),
    };
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function request(app) {
  return Object.fromEntries(
    ['get', 'post', 'put', 'patch', 'delete'].map((method) => [
      method,
      (pathname) => {
        let body;
        const headers = {};
        const chain = {
          send(value) {
            body = value;
            return chain;
          },
          set(name, value) {
            headers[name] = value;
            return chain;
          },
          then(resolve, reject) {
            return sendRequest(app, method.toUpperCase(), pathname, body, headers).then(
              resolve,
              reject,
            );
          },
        };
        return chain;
      },
    ]),
  );
}

module.exports = request;
