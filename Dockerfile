# Playwright's own image ships the exact Chromium build lib/tiktokProfileScraper.js
# launches (see chromium.launch() there) plus its OS-level deps — cheaper and
# more reliable than installing playwright-core on a bare node image and
# running `npx playwright install-deps` ourselves. Keep this tag in sync with
# the "playwright" version in package.json.
FROM mcr.microsoft.com/playwright:v1.63.0-noble

WORKDIR /app

# Dependencies first so `npm ci` only reruns when package*.json actually
# changes, not on every source edit.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Run as the image's built-in non-root user (uid/gid 1001, see
# https://playwright.dev/docs/docker) rather than root — Chromium refuses
# its own sandbox under root (Playwright falls back to --no-sandbox), which
# drops a real security boundary for a process that renders untrusted TikTok
# profile pages. /app must be writable by pwuser since npm ci above ran (and
# left node_modules owned by) root.
RUN chown -R pwuser:pwuser /app
USER pwuser

# FACE_SIDECAR_URL is intentionally not set here — it defaults to
# http://127.0.0.1:8011 (lib/config.js), which is wrong once this runs in a
# container. Point it at the tgdl-faces sidecar reachable from inside the
# container (e.g. http://host.docker.internal:8011 on Docker Desktop) via
# `docker run -e` / compose, not baked into the image.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8012 \
    FACE_DATA_DIR=/data \
    FACE_MEDIA_DIR=/data/media

# HOST=0.0.0.0 is a non-loopback bind — server.js refuses to start without
# INDEXER_AUTH_TOKEN set, so that must be supplied at `docker run` / compose
# time too.

EXPOSE 8012

CMD ["node", "server.js"]
