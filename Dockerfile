# Playwright's own image ships the exact Chromium build lib/tiktokProfileScraper.js
# launches (see chromium.launch() there) plus its OS-level deps — cheaper and
# more reliable than installing playwright-core on a bare node image and
# running `bunx playwright install-deps` ourselves. Keep this tag in sync with
# the "playwright" version in package.json.
# Take Bun from its versioned official image, then keep Playwright's matching
# Chromium build and OS libraries in the final image.
FROM oven/bun:canary@sha256:5e30979694443e5784b589d1a069de1bd2abeee106b47047d43db75844992e35 AS bun-runtime

FROM mcr.microsoft.com/playwright:v1.63.0-noble

COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

# ffmpeg/ffprobe: runtime deps for faceIndexer.js's video frame-sampling,
# dedupScanner.js's video dHash, and thumbnailer.js's video grid thumbnails
# — none of them bundle their own binary (unlike sharp, which does), they
# just spawn `ffmpeg`/`ffprobe` off PATH. Playwright's own base image
# doesn't include either; each of the three call sites above swallows the
# resulting ENOENT silently (a missing binary reads the same as "this
# particular frame grab failed," not a startup error), so without this the
# gap surfaces as spookily-quiet feature failure — no video faces ever
# detected, no video dedup hashes, no video grid thumbnails — rather than
# a loud one.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/tiktok-extractors \
    && /opt/tiktok-extractors/bin/pip install --no-cache-dir yt-dlp==2026.12.6 gallery-dl==1.32.22

# Run as the image's built-in non-root user (uid/gid 1001, see
# https://playwright.dev/docs/docker) rather than root — Chromium refuses
# its own sandbox under root (Playwright falls back to --no-sandbox), which
# drops a real security boundary for a process that renders untrusted TikTok
# profile pages. Switching before the install and copies below makes pwuser
# own /app from the start: a later `chown -R` would store a second copy of
# node_modules (about 100 MB) in its own layer.
RUN mkdir -p /data && chown pwuser:pwuser /app /data
USER pwuser

# Dependencies first so `bun install` only reruns when package.json or bun.lock
# changes, not on every source edit.
COPY --chown=pwuser:pwuser package.json bun.lock ./
# Install once with development tooling so the package prepare hook and the
# better-sqlite3 native-addon install can run, then prune dev dependencies
# without rerunning lifecycle scripts in the production image.
RUN bun install --frozen-lockfile \
    && bun install --frozen-lockfile --production --ignore-scripts

COPY --chown=pwuser:pwuser . .

# ROLLCALL_SIDECAR_URL is intentionally not set here — it defaults to
# http://127.0.0.1:8011 (lib/config.js), which is wrong once this runs in a
# container. Point it at the tgdl-faces sidecar reachable from inside the
# container (e.g. http://host.docker.internal:8011 on Docker Desktop) via
# `docker run -e` / compose, not baked into the image.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8012 \
    ROLLCALL_DATA_DIR=/data \
    TIKTOK_YTDLP_PATH=/opt/tiktok-extractors/bin/yt-dlp \
    TIKTOK_GALLERY_DL_PATH=/opt/tiktok-extractors/bin/gallery-dl \
    ROLLCALL_MEDIA_DIR=/data/media

# HOST=0.0.0.0 is a non-loopback bind — server.js refuses to start without
# INDEXER_AUTH_TOKEN set, so that must be supplied at `docker run` / compose
# time too.

EXPOSE 8012

CMD ["bun", "server.js"]
