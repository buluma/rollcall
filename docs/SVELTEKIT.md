# SvelteKit web client

The new client lives in `web/` and runs as a separate Node process using SvelteKit's Node adapter. The existing `indexer` service remains responsible for the API, authentication, SQLite state, media files, indexing, downloads, and embeddable Express routes.

The Compose service publishes the web process on host port `8013`, reachable by the existing reverse proxy. The indexer remains on `8012`. The reverse proxy should send these backend paths to the indexer:

- `/health`
- `/api/*`
- `/tiktok/*`
- `/media-files/*`
- `/index.html`
- `/person.html`
- `/app.js`
- `/navigation.js`
- `/add-media.js`
- `/people-tab.js`
- `/photos-tab.js`
- `/inbox-tab.js`
- `/review-tab.js`
- `/maintenance-tab.js`
- `/duplicates-tab.js`
- `/reverse-search.js`
- `/favorites-tab.js`
- `/following-tab.js`
- `/albums-tab.js`
- `/overview-tab.js`
- `/common.js`
- `/merge-preview.js`
- `/sidebar.js`
- `/lightbox.js`
- `/person.js`
- `/command-palette.js`
- `/shortcuts-cheatsheet.js`

Send page routes and SvelteKit assets to the web service. Keep both services under the same public origin. This lets the browser retain the existing same-origin cookie and CSRF behavior without enabling cross-origin access. More specific backend routes must take precedence over the web fallback.

During the People view migration, keep `/index.html` and `/person.html` routed to the indexer so the remaining legacy views and person detail page remain available. The SvelteKit sidebar sends unported sections to `/index.html?tab=...`; People cards force a full-page navigation to the legacy detail route. Move these routes to SvelteKit as their views are migrated.

The proxy configuration is maintained outside this repository, so adding the Compose service does not switch public traffic. Until that route change is made, the current indexer continues to serve the existing UI on port `8012`.

## Local development

```bash
cd web
bun install --frozen-lockfile
bun run dev
```

The page calls `/api/auth/status` on the same origin. For local UI development, run the indexer on port `8012`; the Vite dev server proxies API, media, health, and legacy person-page requests to it. Production routing is handled by the host reverse proxy.

## Production build

The web container is built independently from the indexer image:

```bash
docker compose build web
docker compose up -d web
```

The production Node server listens on port `3000` in its container. `/healthz` is a web-process liveness endpoint; `/health` remains the indexer's dependency-aware health check.

## Migration boundary

Keep the current `public/` pages available while replacing their UI areas incrementally in `web/src/routes/`. Do not move data access, authentication decisions, or media processing into SvelteKit. Keep `/index.html`, `/person.html`, and the legacy scripts as explicit indexer routes until their views have migrated. When the migrated routes cover the existing UI, switch the proxy's page fallback to port `8013`; API and file paths continue to go to port `8012`.
