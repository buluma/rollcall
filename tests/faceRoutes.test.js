"use strict";

jest.mock("../lib/logger", () => ({
  custom: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

const express = require("express");
const request = require("supertest");
const { createFaceRoutes } = require("../lib/faceRoutes");

function buildApp(facesBuildIndex, overrides = {}) {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/media",
    createFaceRoutes({
      mediaDataDir: "/media",
      scanMediaDir: (dir, base, out) => {
        out.push({ url: "/media-files/a.jpg", type: "image" });
      },
      mediaExts: new Map([[".jpg", "image"]]),
      facesBuildIndex,
      facesStatus: () => ({
        running: false,
        done: 0,
        total: 0,
        phase: "idle",
        error: null,
      }),
      getPersons: () => [],
      getFaceCoverage: () => ({ indexed: [], detected: [] }),
      renamePerson: () => true,
      mergePerson: () => true,
      deletePerson: () => true,
      deleteMediaFile: () => ({ ok: true }),
      linkPersonJid: () => true,
      getFavorites: () => [],
      toggleFavorite: () => true,
      ...overrides,
    }),
  );
  return app;
}

// POST /index-faces used to call buildIndex() directly and .catch(() => {})
// the outcome — a { busy: true } result (another run already in progress)
// meant the scanned files were silently dropped with nobody ever retrying
// them, while the response still claimed { started: true }.
describe("POST /index-faces does not drop a batch when buildIndex reports busy", () => {
  test("a busy outcome is retried until buildIndex actually runs", async () => {
    const facesBuildIndex = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, busy: true })
      .mockResolvedValueOnce({
        ok: true,
        indexed: 1,
        skipped: [],
        retryable: false,
      });

    const app = buildApp(facesBuildIndex);

    const res = await request(app).post("/api/media/index-faces");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ started: true, total: 1 });

    // The queue drains asynchronously after the response is sent.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    expect(facesBuildIndex).toHaveBeenCalledTimes(2);
    expect(facesBuildIndex).toHaveBeenNthCalledWith(1, [
      { url: "/media-files/a.jpg", type: "image" },
    ]);
    expect(facesBuildIndex).toHaveBeenNthCalledWith(2, [
      { url: "/media-files/a.jpg", type: "image" },
    ]);
  });
});

// Favorites routes
describe("GET /favorites returns favorite media URLs", () => {
  test("returns empty favorites by default", async () => {
    const getFavorites = jest.fn(() => []);
    const app = express();
    app.use(express.json());
    app.use(
      "/api/media",
      createFaceRoutes({
        mediaDataDir: "/media",
        scanMediaDir: () => {},
        mediaExts: new Map([[".jpg", "image"]]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites,
        toggleFavorite: () => true,
        isFavorite: () => false,
        getFavoriteMedia: () => [],
      }),
    );
    const res = await request(app).get("/api/media/favorites");
    expect(res.status).toBe(200);
    expect(res.body.favorites).toEqual([]);
  });

  test("returns favorites from getFavorites", async () => {
    const getFavorites = jest.fn(() => [
      "/media-files/photo.jpg",
      "/media-files/video.mp4",
    ]);
    const app = express();
    app.use(express.json());
    app.use(
      "/api/media",
      createFaceRoutes({
        mediaDataDir: "/media",
        scanMediaDir: () => {},
        mediaExts: new Map([[".jpg", "image"]]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites,
        toggleFavorite: () => true,
        isFavorite: () => false,
        getFavoriteMedia: () => [],
      }),
    );
    const res = await request(app).get("/api/media/favorites");
    expect(res.status).toBe(200);
    expect(res.body.favorites).toEqual([
      "/media-files/photo.jpg",
      "/media-files/video.mp4",
    ]);
  });
});

describe("POST /favorites toggles favorite status", () => {
  test("toggles a URL to favorited", async () => {
    const toggleFavorite = jest.fn(() => true);
    const getFavorites = jest.fn(() => []);
    const app = express();
    app.use(express.json());
    app.use(
      "/api/media",
      createFaceRoutes({
        mediaDataDir: "/media",
        scanMediaDir: () => {},
        mediaExts: new Map([[".jpg", "image"]]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites,
        toggleFavorite,
      }),
    );
    const res = await request(app)
      .post("/api/media/favorites")
      .send({ url: "/media-files/photo.jpg" });
    expect(res.status).toBe(200);
    expect(res.body.favorited).toBe(true);
    expect(toggleFavorite).toHaveBeenCalledWith("/media-files/photo.jpg");
  });

  test("returns 400 when url is missing", async () => {
    const toggleFavorite = jest.fn();
    const app = buildApp(jest.fn(), { toggleFavorite });
    const res = await request(app).post("/api/media/favorites").send({});
    expect(res.status).toBe(400);
    expect(toggleFavorite).not.toHaveBeenCalled();
  });

  // toggleFavorite() returns null (not false) for a url normalizeMediaUrl
  // rejects — false means a valid url was just unfavorited, a genuinely
  // different outcome from "this input was garbage". Conflating the two
  // used to report bad input as a successful removal.
  test("returns 400 when toggleFavorite rejects the url as invalid", async () => {
    const toggleFavorite = jest.fn(() => null);
    const app = buildApp(jest.fn(), { toggleFavorite });
    const res = await request(app)
      .post("/api/media/favorites")
      .send({ url: "not-a-media-url" });
    expect(res.status).toBe(400);
    expect(toggleFavorite).toHaveBeenCalledWith("not-a-media-url");
  });
});

describe("GET /favorites/media returns favorite media", () => {
  test("returns empty when no favorites", async () => {
    const getFavorites = jest.fn(() => []);
    const app = buildApp(jest.fn(), { getFavorites });
    const res = await request(app).get("/api/media/favorites/media");
    expect(res.status).toBe(200);
    expect(res.body.media).toEqual([]);
    expect(getFavorites).toHaveBeenCalled();
  });
});

// Each POST /index-faces enqueues a full scanMediaDir() snapshot. Two clicks
// landing while buildIndex is still busy used to pile up duplicate entries
// for the same file — buildIndex() doesn't dedupe its input, so the same
// file would get detected twice in one run.
describe("POST /index-faces coalesces repeated scans of the same file", () => {
  test("two scans queued back to back only index the file once", async () => {
    const facesBuildIndex = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, busy: true })
      .mockResolvedValueOnce({
        ok: true,
        indexed: 1,
        skipped: [],
        retryable: false,
      });

    const app = buildApp(facesBuildIndex);

    await request(app).post("/api/media/index-faces");
    await request(app).post("/api/media/index-faces");

    await new Promise((resolve) => setTimeout(resolve, 1100));

    expect(facesBuildIndex).toHaveBeenCalledTimes(2);
    for (const call of facesBuildIndex.mock.calls) {
      expect(call[0]).toEqual([{ url: "/media-files/a.jpg", type: "image" }]);
    }
  });
});

// Favorites callbacks are optional — a host app that doesn't wire favorite
// support shouldn't be forced to stub out no-op functions just to mount
// this router, and the routes that need one must not exist at all rather
// than 500ing on a missing callback.
describe("favorites routes are omitted when their callbacks aren't supplied", () => {
  test("GET/POST /favorites and GET /favorites/media all 404", async () => {
    const app = buildApp(jest.fn(), {
      getFavorites: undefined,
      toggleFavorite: undefined,
    });

    expect((await request(app).get("/api/media/favorites")).status).toBe(404);
    expect(
      (
        await request(app)
          .post("/api/media/favorites")
          .send({ url: "/media-files/a.jpg" })
      ).status,
    ).toBe(404);
    expect((await request(app).get("/api/media/favorites/media")).status).toBe(
      404,
    );
  });
});

describe("DELETE /api/media/batch batch delete", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "fpi-batch-routes-media-"),
    );
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fpi-batch-routes-data-"));
    process.env.FACE_MEDIA_DIR = mediaDir;
    process.env.FACE_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  function seedIndex() {
    fs.writeFileSync(path.join(mediaDir, "a.jpg"), "bytes-a");
    fs.writeFileSync(path.join(mediaDir, "b.jpg"), "bytes-b");
    fs.writeFileSync(path.join(mediaDir, "c.jpg"), "bytes-c");
    fs.mkdirSync(path.join(dataDir, ".faces"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "face-index.json"),
      JSON.stringify({
        version: 2,
        model: "buffalo_l",
        dim: 512,
        indexed: ["hash-a", "hash-b", "hash-c"],
        indexedUrls: [
          "/media-files/a.jpg",
          "/media-files/b.jpg",
          "/media-files/c.jpg",
        ],
        faces: [
          {
            id: "f1",
            mediaUrl: "/media-files/a.jpg",
            personId: "p1",
            embedding: Array(512).fill(0.1),
            qualityScore: 0.9,
            cropUrl: "/api/media/face/f1.jpg",
          },
          {
            id: "f2",
            mediaUrl: "/media-files/b.jpg",
            personId: "p1",
            embedding: Array(512).fill(0.2),
            qualityScore: 0.9,
            cropUrl: "/api/media/face/f2.jpg",
          },
          {
            id: "f3",
            mediaUrl: "/media-files/c.jpg",
            personId: "p2",
            embedding: Array(512).fill(0.3),
            qualityScore: 0.9,
            cropUrl: "/api/media/face/f3.jpg",
          },
        ],
        persons: [
          {
            id: "p1",
            name: "Alice",
            mediaUrls: ["/media-files/a.jpg", "/media-files/b.jpg"],
            faceCount: 2,
          },
          {
            id: "p2",
            name: "Bob",
            mediaUrls: ["/media-files/c.jpg"],
            faceCount: 1,
          },
        ],
      }),
    );
  }

  test("deletes multiple files via batch endpoint", async () => {
    seedIndex();
    const request = require("supertest");
    const { createFaceRoutes } = require("../lib/faceRoutes");
    const faceIndexer = require("../lib/faceIndexer");

    const app = express();
    app.use(express.json());
    app.use(
      "/api/media",
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: () => {},
        mediaExts: new Map([[".jpg", "image"]]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        deleteMediaFile: () => ({ ok: true }),
        deleteMediaFiles: faceIndexer.deleteMediaFiles,
        linkPersonJid: () => true,
      }),
    );

    const res = await request(app)
      .delete("/api/media/batch")
      .send({ urls: ["/media-files/a.jpg", "/media-files/c.jpg"] });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(2);
    expect(res.body.total).toBe(2);
  });

  test("400s when urls is missing", async () => {
    seedIndex();
    const request = require("supertest");
    const { createFaceRoutes } = require("../lib/faceRoutes");

    const app = express();
    app.use(express.json());
    app.use(
      "/api/media",
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: () => {},
        mediaExts: new Map([[".jpg", "image"]]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        deleteMediaFile: () => ({ ok: true }),
        deleteMediaFiles: (urls) => ({ ok: true, total: urls.length, deleted: urls.length, results: urls.map(() => ({ ok: true })) }),
        linkPersonJid: () => true,
      }),
    );

    const res = await request(app).delete("/api/media/batch").send({});
    expect(res.status).toBe(400);
  });

  test("returns 501 when deleteMediaFiles not supplied", async () => {
    seedIndex();
    const request = require("supertest");
    const { createFaceRoutes } = require("../lib/faceRoutes");

    const app = express();
    app.use(express.json());
    app.use(
      "/api/media",
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: () => {},
        mediaExts: new Map([[".jpg", "image"]]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
      }),
    );

    const res = await request(app)
      .delete("/api/media/batch")
      .send({ urls: ["/media-files/a.jpg"] });
    expect(res.status).toBe(501);
  });
});
