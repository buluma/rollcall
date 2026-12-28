/* global Bun, Response, URL */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPhotoSidecar } = require('../lib/photoSidecar');

const BACKUP = 'http://backup:8011';
const noAnswer = { ok: false, error: 'timeout' };

// Stands in for faceSidecarClient. `main` and `backup` give each machine's
// reply to a call; health is its reply to the check before a video.
function fakeClient({ main, backup, mainHealth = { ok: true }, backupHealth = { ok: true } }) {
  const calls = [];
  const answer = (method) => (input, opts) => {
    const onBackup = opts?.url === BACKUP;
    calls.push({ method, on: onBackup ? 'backup' : 'main', input, opts });
    return Promise.resolve((onBackup ? backup : main)(method, input));
  };
  return {
    calls,
    used: () => calls.map(({ method, on }) => `${method}:${on}`),
    health: (opts) => {
      calls.push({ method: 'health', on: opts?.url === BACKUP ? 'backup' : 'main' });
      return Promise.resolve(opts?.url === BACKUP ? backupHealth : mainHealth);
    },
    detectObjects: answer('detectObjects'),
    detectFaces: answer('detectFaces'),
    embedImage: answer('embedImage'),
  };
}

const works = (method) => ({ ok: true, method });
const fails = () => noAnswer;

let warnings;
const logger = { warn: (message) => warnings.push(message) };

beforeEach(() => {
  warnings = [];
});

describe('createPhotoSidecar', () => {
  test('without a backup it is the ordinary client', () => {
    const client = fakeClient({ main: works, backup: works });

    expect(createPhotoSidecar({ client, backupUrl: '' })).toBe(client);
    expect(createPhotoSidecar({ client, backupUrl: undefined })).toBe(client);
  });

  test('uses the main sidecar while it answers, and checks it once per video', async () => {
    const client = fakeClient({ main: works, backup: fails });
    const sidecar = createPhotoSidecar({ client, backupUrl: BACKUP, logger });

    expect(await sidecar.detectObjects('frame', { minConfidence: 0.4 })).toMatchObject({
      ok: true,
      method: 'detectObjects',
    });
    await sidecar.detectFaces('frame.jpg');
    await sidecar.embedImage('person');

    expect(client.used()).toEqual([
      'health:main',
      'detectObjects:main',
      'detectFaces:main',
      'embedImage:main',
    ]);
    expect(client.calls[1]).toMatchObject({ input: 'frame', opts: { minConfidence: 0.4 } });
    expect(warnings).toEqual([]);
  });

  // A sleeping Mac never answers, and each call to it would wait a full minute.
  test('uses the backup for the whole video when the main sidecar is away', async () => {
    const client = fakeClient({ main: fails, backup: works, mainHealth: noAnswer });
    const sidecar = createPhotoSidecar({ client, backupUrl: BACKUP, logger });

    expect(await sidecar.detectObjects('frame', { minConfidence: 0.4 })).toMatchObject({
      ok: true,
    });
    await sidecar.detectFaces('frame.jpg');
    await sidecar.embedImage('person');

    expect(client.used()).toEqual([
      'health:main',
      'health:backup',
      'detectObjects:backup',
      'detectFaces:backup',
      'embedImage:backup',
    ]);
    expect(client.calls[2].opts.minConfidence).toBe(0.4);
    expect(warnings).toHaveLength(1);
  });

  // The backup is another machine, which cannot read this one's files.
  test('never sends the backup a file path', async () => {
    const client = fakeClient({ main: fails, backup: works, mainHealth: noAnswer });

    await createPhotoSidecar({ client, backupUrl: BACKUP, logger }).detectFaces('frame.jpg');

    expect(client.calls.at(-1).opts.pathMode).toBe(false);
  });

  test('moves to the backup when the main sidecar goes away during a video', async () => {
    let awake = true;
    const client = fakeClient({
      main: (method) => (awake ? works(method) : noAnswer),
      backup: works,
    });
    const sidecar = createPhotoSidecar({ client, backupUrl: BACKUP, logger });

    await sidecar.detectObjects('one');
    awake = false;
    expect(await sidecar.detectFaces('one.jpg')).toMatchObject({ ok: true });
    await sidecar.embedImage('one');

    expect(client.used()).toEqual([
      'health:main',
      'detectObjects:main',
      'detectFaces:main',
      'detectFaces:backup',
      'embedImage:backup',
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('timeout');
  });

  test('moves to the backup when the main sidecar cannot load its model', async () => {
    const client = fakeClient({
      main: () => ({ ok: false, error: 'detection_not_ready', status: 503 }),
      backup: works,
    });
    const sidecar = createPhotoSidecar({ client, backupUrl: BACKUP, logger });

    expect(await sidecar.detectObjects('one')).toMatchObject({ ok: true });
    expect(client.used()).toEqual(['health:main', 'detectObjects:main', 'detectObjects:backup']);
    expect(warnings[0]).toContain('detection_not_ready');
  });

  // The backup would refuse a bad picture just the same.
  test('an error the main sidecar answers with is not retried', async () => {
    const refused = { ok: false, error: 'image_decode_failed', status: 415 };
    const client = fakeClient({ main: () => refused, backup: works });
    const sidecar = createPhotoSidecar({ client, backupUrl: BACKUP, logger });

    expect(await sidecar.detectObjects('broken')).toEqual(refused);
    expect(client.used()).toEqual(['health:main', 'detectObjects:main']);
  });

  test('stays with the main sidecar when the backup is away too', async () => {
    const client = fakeClient({
      main: works,
      backup: fails,
      mainHealth: noAnswer,
      backupHealth: noAnswer,
    });
    const sidecar = createPhotoSidecar({ client, backupUrl: BACKUP, logger });

    expect(await sidecar.detectObjects('frame')).toMatchObject({ ok: true });
    expect(client.used()).toEqual(['health:main', 'health:backup', 'detectObjects:main']);
  });

  test('reports the backup error when neither machine answers', async () => {
    const client = fakeClient({
      main: fails,
      backup: () => ({ ok: false, error: 'connection refused' }),
    });
    const sidecar = createPhotoSidecar({ client, backupUrl: BACKUP, logger });

    expect(await sidecar.detectObjects('frame')).toEqual({
      ok: false,
      error: 'connection refused',
    });
  });
});

// Photos can have a machine of their own, so that indexing never competes with them.
describe('with its own sidecar for photos', () => {
  const PHOTOS = 'http://photos:8011';
  // Here the backup is the sidecar that everything else uses.
  const machines = (photos, backup, photosHealth = { ok: true }) => {
    const calls = [];
    const reply = (method, table) => (input, opts) => {
      calls.push([method, opts?.url, opts?.pathMode]);
      return Promise.resolve(table[opts?.url](method));
    };
    const answers = { [PHOTOS]: photos, [BACKUP]: backup };
    return {
      calls,
      health: (opts) => {
        calls.push(['health', opts?.url]);
        return Promise.resolve(opts?.url === PHOTOS ? photosHealth : { ok: true });
      },
      detectObjects: reply('detectObjects', answers),
      detectFaces: reply('detectFaces', answers),
      embedImage: reply('embedImage', answers),
    };
  };

  test('is used for every call, and never sent a file path', async () => {
    const client = machines(works, fails);
    const sidecar = createPhotoSidecar({ client, url: PHOTOS, backupUrl: BACKUP, logger });

    await sidecar.detectObjects('frame');
    await sidecar.detectFaces('frame.jpg');

    expect(client.calls).toEqual([
      ['health', PHOTOS],
      ['detectObjects', PHOTOS, false],
      ['detectFaces', PHOTOS, false],
    ]);
    expect(warnings).toEqual([]);
  });

  test('gives way to the backup when it is away', async () => {
    const client = machines(fails, works, noAnswer);
    const sidecar = createPhotoSidecar({ client, url: PHOTOS, backupUrl: BACKUP, logger });

    expect(await sidecar.embedImage('person')).toMatchObject({ ok: true });

    expect(client.calls).toEqual([
      ['health', PHOTOS],
      ['health', BACKUP],
      ['embedImage', BACKUP, false],
    ]);
  });

  test('works without a backup, and then reports its own error', async () => {
    const client = machines(fails, works);
    const sidecar = createPhotoSidecar({ client, url: PHOTOS, backupUrl: '', logger });

    expect(await sidecar.detectObjects('frame')).toEqual(noAnswer);
    expect(client.calls).toEqual([['detectObjects', PHOTOS, false]]);
    expect(warnings).toEqual([]);
  });
});

// Over real sockets, through the real client.
describe('with the real client', () => {
  let main;
  let backup;
  let hits;

  beforeEach(() => {
    hits = [];
    backup = Bun.serve({
      port: 0,
      fetch: (req) => {
        hits.push(new URL(req.url).pathname);
        return Response.json({ ok: true, objects: [{ object: 'person', x: 1, y: 2, w: 3, h: 4 }] });
      },
    });
    main = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
  });

  afterEach(() => {
    main.stop(true);
    backup.stop(true);
  });

  test('a main sidecar that refuses connections is replaced by the backup', async () => {
    const client = require('../lib/faceSidecarClient');
    const mainUrl = `http://127.0.0.1:${main.port}`;
    main.stop(true);
    const bound = {
      ...client,
      health: (opts) => client.health({ url: mainUrl, ...opts }),
      detectObjects: (buffer, opts) => client.detectObjects(buffer, { url: mainUrl, ...opts }),
    };
    const sidecar = createPhotoSidecar({
      client: bound,
      backupUrl: `http://127.0.0.1:${backup.port}/`,
      logger,
    });

    const result = await sidecar.detectObjects(new Uint8Array([1, 2, 3]));

    expect(result.objects).toHaveLength(1);
    expect(hits).toEqual(['/health', '/detect-objects']);
  });
});
