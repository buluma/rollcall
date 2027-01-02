# SvelteKit web client

The browser UI lives in `web/` and runs as a separate Node process using SvelteKit's Node adapter. The existing `indexer` service remains responsible for the API, authentication, SQLite state, media files, indexing, downloads, and embeddable Express routes.

The Compose service publishes the web process on host port `8013`, reachable by the existing reverse proxy. The indexer remains on `8012`. The reverse proxy should send these backend paths to the indexer:

- `/health`
- `/api/*`
- `/tiktok/*`
- `/media-files/*`

Send page routes and SvelteKit assets to the web service. Keep both services under the same public origin. This lets the browser retain the existing same-origin cookie and CSRF behavior without enabling cross-origin access. More specific backend routes must take precedence over the web fallback.

The indexer is API-only: it serves no page at `/`, so every page and SvelteKit asset must go to the web service. Old `/index.html?tab=…` and `/person.html?id=…` bookmarks reach the web service like any other page and redirect to the matching SvelteKit route.

The proxy configuration is maintained outside this repository. In production the page fallback goes to the web service on port `8013`, and the backend paths above go to the indexer on port `8012`. The legacy frontend that the indexer used to serve has been removed, so pointing the page fallback back at `8012` no longer restores an older UI; roll back by deploying an earlier web image instead.

## Local development

```bash
cd web
npm ci
npm run dev
```

`web/package-lock.json` is the only lockfile for the web client; the Docker image and CI both install with `npm ci`. Run `npm run check` for the Svelte type check that CI runs.

The page calls `/api/auth/status` on the same origin. For local UI development, run the indexer on port `8012`; the Vite dev server proxies API, TikTok, media, and health requests to it. Old `/index.html` and `/person.html` bookmarks redirect to the matching SvelteKit route (`web/src/lib/legacy-redirects.js`). Production routing is handled by the host reverse proxy.

The web Node server does not proxy the API itself. Opening the web service's own port (for example `8013` from Compose) without a reverse proxy in front shows the page but no data; use the Vite dev server or a same-origin proxy.

## Production build

The web container is built independently from the indexer image:

```bash
docker compose build web
docker compose up -d web
```

The production Node server listens on port `3000` in its container. `/healthz` is a web-process liveness endpoint; `/health` remains the indexer's dependency-aware health check.

## Service boundary

Do not move data access, authentication decisions, or media processing into SvelteKit. The web service renders the UI; the indexer owns the API, authentication, storage, media files, and indexing.

## Media viewer

The media viewer is `web/src/lib/MediaViewer.svelte`, mounted once in the root layout. Pages open it with `openViewer(files, startIndex, options)` from `web/src/lib/media-viewer.svelte.js`; its arguments are:

- `files`: the page's media list (`[{ url, type, ... }]`). The viewer works on its own copy.
- `options.favorite`: `{ isFavorite(url), onToggleFavorite(url) }`, which adds the star and the `f` key. The page keeps its own favorites state; the viewer re-reads it after each toggle.
- `options.delete`: `{ onDelete(url) }`, which adds the delete button and the `d` key. `onDelete` confirms and deletes, and resolves `true` only once the file is gone.
- `options.onReverseSearch(file)`: adds "Find similar images" for images.

Grid cards and captions use `MediaCard.svelte` and `MediaMeta.svelte`, with formatting in `media-format.js`. The viewer uses `.lightbox` markup and classes from `web/static/app.css`, and shortcuts elsewhere can check `.lightbox:not([hidden])` to stay out of its way.

## Hide cover

`web/static/hide-screen.js` covers the page with a fictional terminal on the backquote key (`event.code`, so by position) or on a `rollcall-hide` window event, which the Hide buttons send. It is a plain script in the head of `app.html`, not a module, so a reload while hidden is covered in its first frame. The state is `rollcall-hidden` in `localStorage`, which the other tabs follow; `<html data-covered>` marks a covered page. Never put a real host, user, path or the name of the app on the cover.

- `rollcall-covered` is sent once the cover is up. Media is paused by then and `play()` does nothing until the return, so only what advances by itself, like the Slideshow, has to listen.
- `rollcall-cover-lifting` is sent before the cover lifts, and the script waits for every promise given to `event.detail.waitUntil()`. The root layout uses it to check the sign-in and the Vault, and replaces the page first when either ran out. The check only reads `/api/auth/status` and `/api/vault/status`, which do not renew a session.
- `rollcall-uncovered` is sent once the cover is gone and the focus is back. A sign-in form that appeared behind the cover waits for it to focus its field.
