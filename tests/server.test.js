'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Same reasoning as tests/tiktokRoutes.test.js: factory-mock so jest never
// has to require the real tiktokProfileScraper, whose jsdom dependency
// pulls in ESM-only transitives that jest's CJS auto-mock loader chokes on.
// These tests only exercise the face-routes/UI mounting, not TikTok.
jest.mock('../lib/tiktokClient', () => ({ resolveVideo: jest.fn() }));
jest.mock('../lib/tiktokProfileScraper', () => ({ getProfileWithPosts: jest.fn() }));

describe('standalone server', () => {
    let mediaDir;
    let dataDir;

    beforeEach(() => {
        jest.resetModules();
        mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-media-'));
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-data-'));
    });

    afterEach(() => {
        fs.rmSync(mediaDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
        delete process.env.FACE_MEDIA_DIR;
        delete process.env.FACE_DATA_DIR;
        delete process.env.INDEXER_AUTH_TOKEN;
    });

    it('does not mount /api/media or the UI when FACE_MEDIA_DIR is unset', async () => {
        const request = require('supertest');
        const { createApp } = require('../server');
        const app = createApp();

        const health = await request(app).get('/health');
        expect(health.status).toBe(200);

        const ui = await request(app).get('/');
        expect(ui.status).toBe(404);

        const persons = await request(app).get('/api/media/persons');
        expect(persons.status).toBe(404);
    });

    it('mounts the UI and /api/media when FACE_MEDIA_DIR is set', async () => {
        process.env.FACE_MEDIA_DIR = mediaDir;
        process.env.FACE_DATA_DIR = dataDir;
        const request = require('supertest');
        const { createApp } = require('../server');
        const app = createApp();

        const ui = await request(app).get('/');
        expect(ui.status).toBe(200);

        const persons = await request(app).get('/api/media/persons');
        expect(persons.status).toBe(200);
        expect(persons.body).toEqual({ persons: [] });
    });

    it('/api/media/media-list reflects the media dir without needing a scan', async () => {
        process.env.FACE_MEDIA_DIR = mediaDir;
        process.env.FACE_DATA_DIR = dataDir;
        fs.writeFileSync(path.join(mediaDir, 'a photo #1.jpg'), 'bytes');
        const request = require('supertest');
        const { createApp } = require('../server');
        const app = createApp();

        const res = await request(app).get('/api/media/media-list');

        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([
            { url: '/media-files/a%20photo%20%231.jpg', type: 'image' },
        ]);
    });

    it('gates /api/media and /media-files behind INDEXER_AUTH_TOKEN but leaves the UI open', async () => {
        process.env.FACE_MEDIA_DIR = mediaDir;
        process.env.FACE_DATA_DIR = dataDir;
        process.env.INDEXER_AUTH_TOKEN = 'secret123';
        const request = require('supertest');
        const { createApp } = require('../server');
        const app = createApp();

        const uiNoToken = await request(app).get('/');
        expect(uiNoToken.status).toBe(200);

        const noToken = await request(app).get('/api/media/persons');
        expect(noToken.status).toBe(401);

        const withToken = await request(app)
            .get('/api/media/persons')
            .set('X-Indexer-Token', 'secret123');
        expect(withToken.status).toBe(200);

        fs.writeFileSync(path.join(mediaDir, 'photo.jpg'), 'fake-image-bytes');

        const mediaNoToken = await request(app).get('/media-files/photo.jpg');
        expect(mediaNoToken.status).toBe(401);

        const mediaWithToken = await request(app)
            .get('/media-files/photo.jpg')
            .set('X-Indexer-Token', 'secret123');
        expect(mediaWithToken.status).toBe(200);
    });
});
