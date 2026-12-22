'use strict';

// Send to Telegram API (RC-114), mounted at /api/telegram behind the same
// token / browser-session auth and CSRF check as /api/media. GET /status
// always answers so the UI can tell the feature is off; every other route is
// 404 until the operator sets the Telegram app credentials. A locked Vault
// blocks sending, as it blocks downloads. Phone numbers, codes and passwords
// are never logged or returned.

/**
 * @param {object} options
 * @param {ReturnType<import('./telegramUpload').createTelegramAccount>} [options.account]
 * @param {ReturnType<import('./telegramUpload').createTelegramUploads>} [options.uploads]
 * @param {ReturnType<import('./telegramAutoSend').createTelegramAutoSend>} [options.autoSend]
 * @param {string} [options.destination] - the operator-pinned chat, for display.
 * @param {(req: object) => boolean} [options.vaultLocked]
 */
function createTelegramRoutes({
  account,
  uploads,
  autoSend,
  destination = 'me',
  vaultLocked = () => false,
  routerFactory = () => require('express').Router(),
} = {}) {
  const router = routerFactory();
  const configured = Boolean(account && uploads);
  const destinationLabel = destination === 'me' ? 'Saved Messages' : destination;

  const handle = (fn) => async (req, res) => {
    if (!configured) return res.status(404).json({ error: 'telegram is not configured' });
    try {
      res.json(await fn(req));
    } catch (error) {
      if (!error?.publicError) return res.status(500).json({ error: 'internal server error' });
      res.status(error.status).json({ error: error.code, code: error.code, ...error.details });
    }
  };

  router.get('/status', (req, res) => {
    if (!configured) return res.json({ configured: false });
    const locked = vaultLocked(req);
    res.json({
      configured: true,
      account: account.status(),
      delivery: account.delivery(),
      qr: account.qr(),
      error: account.takeError(),
      destination: destinationLabel,
      vaultLocked: locked,
      jobs: locked ? [] : uploads.recent(),
    });
  });

  router.post(
    '/sign-in',
    handle((req) => account.begin(req.body?.phone)),
  );
  router.post(
    '/sign-in/code',
    handle((req) => account.code(req.body?.code)),
  );
  router.post(
    '/sign-in/qr',
    handle(() => account.beginQr()),
  );
  router.post(
    '/sign-in/resend',
    handle(() => account.resend()),
  );
  router.post(
    '/sign-in/password',
    handle((req) => account.password(req.body?.password)),
  );
  router.post(
    '/sign-in/cancel',
    handle(() => account.cancel()),
  );
  router.post(
    '/disconnect',
    handle(() => account.disconnect()),
  );

  const unlocked = (req) => {
    if (vaultLocked(req))
      throw Object.assign(new Error('vault locked'), {
        publicError: true,
        status: 403,
        code: 'VAULT_LOCKED',
      });
  };

  router.post(
    '/send',
    handle((req) => {
      unlocked(req);
      return uploads.enqueue(req.body?.urls, req.body?.requestKey);
    }),
  );
  router.get(
    '/jobs/:id',
    handle((req) => {
      unlocked(req);
      const job = uploads.job(req.params.id);
      if (!job)
        throw Object.assign(new Error('not found'), {
          publicError: true,
          status: 404,
          code: 'NOT_FOUND',
        });
      return job;
    }),
  );

  // Per-person auto-send (RC-115). Vault people are refused when switching it
  // on, and while the Vault is locked a vaulted person answers 403 as
  // GET /api/media/persons/:id does, so this route reveals nothing more.
  const autoSendRoute = (fn) =>
    handle((req) => {
      if (!autoSend)
        throw Object.assign(new Error('not found'), {
          publicError: true,
          status: 404,
          code: 'NOT_FOUND',
        });
      if (autoSend.vaulted(req.params.id)) unlocked(req);
      return fn(req);
    });
  router.get(
    '/persons/:id/auto-send',
    autoSendRoute((req) => autoSend.setting(req.params.id)),
  );
  router.put(
    '/persons/:id/auto-send',
    autoSendRoute((req) => autoSend.set(req.params.id, req.body?.enabled)),
  );

  // The chats the account can post to, for the per-person picker (RC-118).
  // Every signed-in session may pick any of them: no allow-list, by the
  // owner's decision. `refresh=1` skips the 5-minute cache.
  router.get(
    '/chats',
    handle(async (req) => ({
      ...(await uploads.chats({ refresh: req.query?.refresh === '1' })),
      defaultDestination: destinationLabel,
    })),
  );
  router.put(
    '/persons/:id/auto-send/destination',
    autoSendRoute((req) => autoSend.setDestination(req.params.id, req.body?.destination)),
  );

  return router;
}

module.exports = { createTelegramRoutes };
