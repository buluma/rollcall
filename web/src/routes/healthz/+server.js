export function GET() {
  return new globalThis.Response('ok', {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
