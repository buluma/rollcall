'use strict';

const fs = require('fs');
const express = require('express');

function createFaceRoutes({
    mediaDataDir,
    scanMediaDir,
    mediaExts,
    facesDir,
    facesBuildIndex,
    facesStatus,
    getPersons,
    getFaceCoverage,
    renamePerson,
    mergePerson,
    deletePerson,
    linkPersonJid,
} = {}) {
    if (!mediaDataDir) throw new Error('createFaceRoutes: mediaDataDir required');
    if (typeof scanMediaDir !== 'function')
        throw new Error('createFaceRoutes: scanMediaDir required');
    if (!mediaExts) throw new Error('createFaceRoutes: mediaExts required');
    if (typeof facesBuildIndex !== 'function')
        throw new Error('createFaceRoutes: facesBuildIndex required');
    if (typeof facesStatus !== 'function')
        throw new Error('createFaceRoutes: facesStatus required');
    if (typeof getPersons !== 'function') throw new Error('createFaceRoutes: getPersons required');
    if (typeof getFaceCoverage !== 'function')
        throw new Error('createFaceRoutes: getFaceCoverage required');
    if (typeof renamePerson !== 'function')
        throw new Error('createFaceRoutes: renamePerson required');
    if (typeof mergePerson !== 'function')
        throw new Error('createFaceRoutes: mergePerson required');
    if (typeof deletePerson !== 'function')
        throw new Error('createFaceRoutes: deletePerson required');
    if (typeof linkPersonJid !== 'function')
        throw new Error('createFaceRoutes: linkPersonJid required');

    const router = express.Router();

    if (facesDir) {
        router.use('/face', express.static(facesDir));
    }

    router.get('/persons', (req, res) => {
        try {
            res.json({ persons: getPersons() });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    router.get('/face-coverage', (req, res) => {
        try {
            res.json(getFaceCoverage());
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    router.get('/index-status', (req, res) => {
        res.json(facesStatus());
    });

    // Lists what's currently in mediaDataDir without triggering an index
    // build — for a UI that wants to show what's there (e.g. right after a
    // download) even before "Scan & index" has run on it.
    router.get('/media-list', (req, res) => {
        // scanMediaDir() swallows readdir failures at every level (by
        // design, for recursive subdirs), so a caller can't tell an empty
        // result apart from "couldn't read the directory at all" — check
        // the top-level dir explicitly so a real failure is a real 500.
        try {
            fs.accessSync(mediaDataDir, fs.constants.R_OK);
        } catch (err) {
            return res.status(500).json({ error: `Cannot read media directory: ${err.message}` });
        }
        try {
            const files = [];
            scanMediaDir(mediaDataDir, mediaDataDir, files);
            res.json({ files });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    router.post('/index-faces', (req, res) => {
        const files = [];
        scanMediaDir(mediaDataDir, mediaDataDir, files);
        facesBuildIndex(files).catch(() => {});
        res.json({ started: true, total: files.length });
    });

    router.patch('/persons/:id', (req, res) => {
        const { name, mergeInto, jid } = req.body;
        if (mergeInto) {
            const ok = mergePerson(req.params.id, mergeInto);
            if (!ok) return res.status(404).json({ error: 'Person not found' });
            return res.json({ success: true });
        }
        if (jid !== undefined) {
            const ok = linkPersonJid(req.params.id, jid || null);
            if (!ok) return res.status(404).json({ error: 'Person not found' });
            return res.json({ success: true });
        }
        if (!name || !name.trim()) return res.status(400).json({ error: 'name required' });
        const ok = renamePerson(req.params.id, name.trim());
        if (!ok) return res.status(404).json({ error: 'Person not found' });
        res.json({ success: true });
    });

    router.delete('/persons/:id', (req, res) => {
        const ok = deletePerson(req.params.id);
        if (!ok) return res.status(404).json({ error: 'Person not found' });
        res.json({ success: true });
    });

    // Note: mediaExts is currently only needed by callers; we keep it in the signature
    // so future face endpoints can use it without reaching into other modules.
    void mediaExts;

    return router;
}

module.exports = {
    createFaceRoutes,
};
