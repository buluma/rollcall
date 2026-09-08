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

function buildApp(facesBuildIndex) {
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
      isFavorite: () => false,
      getFavoriteMedia: () => [],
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
        isFavorite: () => false,
        getFavoriteMedia: () => [],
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
    const app = buildApp(toggleFavorite);
    const res = await request(app).post("/api/media/favorites").send({});
    expect(res.status).toBe(400);
  });
});

describe("GET /favorites/media returns favorite media", () => {
  test("returns empty when no favorites", async () => {
    const getFavorites = jest.fn(() => []);
    const app = buildApp(getFavorites);
    const res = await request(app).get("/api/media/favorites/media");
    expect(res.status).toBe(200);
    expect(res.body.media).toEqual([]);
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
