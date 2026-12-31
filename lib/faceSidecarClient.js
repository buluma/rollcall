'use strict';

const fs = require('fs');
const config = require('./config');

const EXPECTED_DIM = 512;

function normalizeUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  return raw.replace(/\/+$/, '');
}

function timeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || 1));
  return { controller, timer };
}

function errorMessage(err) {
  if (!err) return 'unknown_error';
  if (err.name === 'AbortError') return 'timeout';
  return err.message || String(err);
}

async function readJsonResponse(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// How long to wait before asking a busy sidecar again when it doesn't say.
const BUSY_RETRY_MS = 1000;

// Asks again while the sidecar has no free slot, for up to the caller's
// timeout. After that it counts as a sidecar that never answered: `status` is
// left out, because callers take an answer with a status as final for the file.
async function requestJson(pathname, body, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || config.ROLLCALL_SIDECAR_TIMEOUT_MS || 60000);
  const giveUpAt = Date.now() + timeoutMs;
  for (;;) {
    const { retryAfterMs, ...result } = await sendRequest(pathname, body, { ...opts, timeoutMs });
    if (result.error !== 'sidecar_busy') return result;
    if (Date.now() + retryAfterMs >= giveUpAt) return { ok: false, error: 'sidecar_busy' };
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
  }
}

async function sendRequest(pathname, body, opts) {
  const baseUrl = normalizeUrl(opts.url || config.ROLLCALL_SIDECAR_URL);
  if (!baseUrl) return { ok: false, error: 'sidecar_url_unset' };

  const { controller, timer } = timeoutSignal(opts.timeoutMs);

  const binary = body instanceof Uint8Array;
  const contentType = binary ? 'application/octet-stream' : 'application/json';
  try {
    const res = await fetch(`${baseUrl}${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': contentType },
      body: body === undefined || binary ? body : JSON.stringify(body),
      signal: controller.signal,
      // Turns off Bun's own 300 s idle limit, which would cut a longer timeoutMs
      // short: /cluster is silent until it is done. Node ignores the option.
      timeout: false,
    });
    const json = await readJsonResponse(res);
    if (!res.ok) {
      const code = json?.code || json?.error || `http_${res.status}`;
      const retryAfterMs = Number(res.headers?.get('Retry-After')) * 1000 || BUSY_RETRY_MS;
      return { ok: false, error: String(code), status: res.status, body: json, retryAfterMs };
    }
    return { ok: true, body: json, status: res.status };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  } finally {
    clearTimeout(timer);
  }
}

function parseEmbedding(value, dim = EXPECTED_DIM) {
  if (!Array.isArray(value) || value.length !== dim) return null;
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    const n = Number(value[i]);
    if (!Number.isFinite(n)) return null;
    out[i] = n;
  }
  return out;
}

function parseDetectBody(body) {
  if (!body || !Array.isArray(body.faces)) return { faces: [], skipped: 0 };
  const faces = [];
  let skipped = 0;

  for (const face of body.faces) {
    const embedding = parseEmbedding(face?.embedding);
    if (!embedding) {
      skipped++;
      continue;
    }
    const x = Number(face.x);
    const y = Number(face.y);
    const w = Number(face.w);
    const h = Number(face.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
      skipped++;
      continue;
    }
    const points = face.landmarks;
    const valid =
      Array.isArray(points) &&
      points.length >= 3 &&
      points
        .slice(0, 3)
        .every(
          (point) =>
            Array.isArray(point) && point.length >= 2 && point.slice(0, 2).every(Number.isFinite),
        );
    faces.push({
      ...(valid ? { landmarks: points } : {}),
      x,
      y,
      w,
      h,
      score: Number.isFinite(Number(face.score)) ? Number(face.score) : 0,
      embedding,
    });
  }

  return { faces, skipped };
}

async function health(opts = {}) {
  const result = await requestJson('/health', undefined, {
    ...opts,
    timeoutMs: opts.timeoutMs || 5000,
  });
  if (!result.ok) return result;
  const body = result.body || {};
  return {
    ok: body.ok !== false,
    url: normalizeUrl(opts.url || config.ROLLCALL_SIDECAR_URL),
    model: body.model || body.detector || null,
    version: body.version || null,
    body,
  };
}

// `embed: false` is for callers that only need boxes and landmarks (from `body`).
// Making embeddings is most of a CPU sidecar's work. `faces` is empty then, and
// an older sidecar ignores the option.
async function detectFaces(absPath, opts = {}) {
  if (!absPath) return { ok: false, error: 'path_required' };
  const options = opts.embed === false ? { embed: false } : {};

  const pathMode =
    typeof opts.pathMode === 'boolean' ? opts.pathMode : Boolean(config.ROLLCALL_PRIMARY_PATH_MODE);

  async function callWithPath() {
    return requestJson(
      '/detect',
      { path: absPath, ...options },
      {
        ...opts,
        timeoutMs: opts.timeoutMs || config.ROLLCALL_SIDECAR_TIMEOUT_MS,
      },
    );
  }

  async function callWithBase64() {
    let imageB64;
    try {
      imageB64 = fs.readFileSync(absPath).toString('base64');
    } catch (err) {
      return { ok: false, error: `read_failed:${errorMessage(err)}` };
    }
    return requestJson(
      '/detect',
      { image_b64: imageB64, ...options },
      {
        ...opts,
        timeoutMs: opts.timeoutMs || config.ROLLCALL_SIDECAR_TIMEOUT_MS,
      },
    );
  }

  let result = pathMode ? await callWithPath() : await callWithBase64();
  if (!result.ok && pathMode && [403, 404].includes(result.status)) {
    result = await callWithBase64();
  }
  if (!result.ok) return result;

  const parsed = parseDetectBody(result.body);
  return {
    ok: true,
    faces: parsed.faces,
    skipped: parsed.skipped,
    imageW: Number(result.body?.image_w) || null,
    imageH: Number(result.body?.image_h) || null,
    body: result.body,
  };
}

function parseClusterBody(body, inputCount) {
  if (!body || !Array.isArray(body.clusters) || !Array.isArray(body.noise)) {
    return { ok: false, error: 'invalid_cluster_shape' };
  }

  const seen = new Set();
  const clusters = [];

  for (const cluster of body.clusters) {
    if (!Array.isArray(cluster?.member_idxs) || cluster.member_idxs.length === 0) {
      return { ok: false, error: 'invalid_cluster_members' };
    }
    const memberIdxs = [];
    for (const rawIdx of cluster.member_idxs) {
      const idx = Number(rawIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= inputCount || seen.has(idx)) {
        return { ok: false, error: 'invalid_cluster_member_idx' };
      }
      seen.add(idx);
      memberIdxs.push(idx);
    }
    const centroid = parseEmbedding(cluster.centroid);
    if (!centroid) return { ok: false, error: 'invalid_cluster_centroid' };
    clusters.push({
      memberIdxs,
      centroid,
      faceCount: Number(cluster.face_count) || memberIdxs.length,
    });
  }

  const noise = [];
  for (const rawIdx of body.noise) {
    const idx = Number(rawIdx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= inputCount || seen.has(idx)) {
      return { ok: false, error: 'invalid_noise_idx' };
    }
    seen.add(idx);
    noise.push(idx);
  }

  if (seen.size !== inputCount) return { ok: false, error: 'cluster_coverage_mismatch' };
  return { ok: true, clusters, noise };
}

// Every embedding, then one quality score per face, as little-endian 32-bit
// floats. As JSON, a library of 33,000 faces is 360 MB instead of 68, and
// writing and reading it holds up both servers for many seconds.
function packFaces(faces) {
  const packed = new DataView(new ArrayBuffer(faces.length * (EXPECTED_DIM + 1) * 4));
  let offset = 0;
  const write = (value) => {
    packed.setFloat32(offset, value, true);
    offset += 4;
  };
  for (const { embedding } of faces) for (const value of embedding) write(value);
  for (const { qualityScore } of faces) write(qualityScore);
  return new Uint8Array(packed.buffer);
}

async function clusterFaces(faces, opts = {}) {
  const inputFaces = (Array.isArray(faces) ? faces : []).map((face) => ({
    embedding: face?.embedding,
    qualityScore: Number.isFinite(Number(face?.qualityScore)) ? Number(face.qualityScore) : 0.5,
  }));
  if (inputFaces.some(({ embedding }) => embedding?.length !== EXPECTED_DIM))
    return { ok: false, error: 'invalid_embedding' };

  const options = {
    eps: Number(opts.eps || config.ROLLCALL_CLUSTER_EPSILON || 1.05),
    min_points: Number(opts.minPoints || config.ROLLCALL_CLUSTER_MIN_POINTS || 2),
    quality_weighted_centroid: opts.qualityWeightedCentroid !== false,
  };
  const requestOpts = {
    ...opts,
    timeoutMs: opts.timeoutMs || config.ROLLCALL_CLUSTER_TIMEOUT_MS,
  };
  const query = new URLSearchParams({ dim: EXPECTED_DIM, ...options });
  let result = await requestJson(`/cluster-packed?${query}`, packFaces(inputFaces), requestOpts);
  // A sidecar from before the packed form.
  if (result.status === 404) {
    const requestFaces = inputFaces.map(({ embedding, qualityScore }) => ({
      embedding: Array.from(embedding),
      quality_score: qualityScore,
    }));
    result = await requestJson('/cluster', { faces: requestFaces, ...options }, requestOpts);
  }
  if (!result.ok) return result;

  const parsed = parseClusterBody(result.body, inputFaces.length);
  if (!parsed.ok) return parsed;
  return { ok: true, clusters: parsed.clusters, noise: parsed.noise, body: result.body };
}

// CLIP ViT-B/32 (the sidecar's /embed-* model). Also 512, but that's a
// coincidence with ArcFace's EXPECTED_DIM above, not a shared contract.
const CLIP_DIM = 512;

function embeddingResult(result) {
  if (!result.ok) return result;
  const embedding = parseEmbedding(result.body?.embedding, CLIP_DIM);
  return embedding ? { ok: true, embedding } : { ok: false, error: 'bad_embedding' };
}

// CLIP image embedding (L2-normalised by the sidecar) for semantic search.
async function embedImage(buffer, opts = {}) {
  return embeddingResult(
    await requestJson('/embed-image', { image_b64: Buffer.from(buffer).toString('base64') }, opts),
  );
}

const CLIP_MAX_BATCH_SIZE = 8;

// Keep the sidecar's result order so the backfill associates each vector
// with the correct thumbnail. Let the indexer pace fallbacks to old servers.
async function embedImages(buffers, opts = {}) {
  if (!buffers.length || buffers.length > CLIP_MAX_BATCH_SIZE) {
    return { ok: false, error: 'bad_embedding_batch_size' };
  }
  const images_b64 = buffers.map((buffer) => Buffer.from(buffer).toString('base64'));
  const result = await requestJson('/embed-image/batch', { images_b64 }, opts);
  if (!result.ok) return result;
  const rows = result.body?.results;
  if (!Array.isArray(rows) || rows.length !== buffers.length) {
    return { ok: false, error: 'bad_embedding_batch' };
  }
  return {
    ok: true,
    results: Array.from(rows, (row) =>
      typeof row?.error === 'string'
        ? { ok: false, error: row.error }
        : embeddingResult({ ok: true, body: row }),
    ),
  };
}

// CLIP text embedding in the same space as embedImage, for a search query.
async function embedText(text, opts = {}) {
  const query = String(text || '').trim();
  if (!query) return { ok: false, error: 'text_required' };
  return embeddingResult(await requestJson('/embed-text', { text: query }, opts));
}

// On-screen text via the sidecar's Apple Vision OCR (macOS sidecars only;
// others answer 503 vision_ocr_not_ready). `text` is empty when none found.
async function ocrImage(buffer, opts = {}) {
  const result = await requestJson(
    '/ocr-vision',
    { image_b64: Buffer.from(buffer).toString('base64') },
    opts,
  );
  if (!result.ok) return result;
  const body = result.body?.result;
  if (typeof body?.text !== 'string' || !Number.isFinite(Number(body.confidence))) {
    return { ok: false, error: 'bad_ocr_result' };
  }
  return {
    ok: true,
    text: body.text,
    confidence: Number(body.confidence),
    lines: Number(body.lines) || 0,
  };
}

// YOLO object detection (80 COCO classes, "person" among them), with boxes in
// the image's own pixels. Finds people whose face is turned away or covered.
async function detectObjects(buffer, opts = {}) {
  const body = { image_b64: Buffer.from(buffer).toString('base64') };
  if (opts.minConfidence !== undefined) body.confidence = opts.minConfidence;
  const result = await requestJson('/detect-objects', body, opts);
  if (!result.ok) return result;
  if (!Array.isArray(result.body?.objects)) return { ok: false, error: 'bad_objects_result' };
  return { ok: true, objects: result.body.objects };
}

module.exports = {
  health,
  detectFaces,
  clusterFaces,
  embedImage,
  embedImages,
  embedText,
  ocrImage,
  detectObjects,
  normalizeUrl,
  EXPECTED_DIM,
  CLIP_DIM,
  CLIP_MAX_BATCH_SIZE,
};
