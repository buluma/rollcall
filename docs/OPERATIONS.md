# Operations

This guide covers the standalone server. Applications that embed Rollcall's
routes own their process lifecycle, but the data-directory rules still apply.

## Data ownership and backups

Run only one Rollcall process that can write a given `ROLLCALL_DATA_DIR`.
Rollcall protects its JSON stores with temp-file-and-rename writes, which
prevents a partial file if a single process crashes. It does not coordinate
multiple processes sharing the same directory; concurrent writers can still
overwrite each other's latest index, metadata, exclusion-list, or dedup-cache
updates.

Back up the complete data directory, including:

- `rollcall-index.json` and `.rollcall/` face crops;
- `media-meta.json` and `.media-thumbs/`;
- `excluded-video-ids.json`, `dedup-hashes.json`, and `dedup-results.json`;
- `vault.json` and `.vault-trash/` for uploaded-item metadata and recovery;
- the media directory itself when it sits beneath `ROLLCALL_DATA_DIR`.

Stop the writer before taking a filesystem-level backup, or use a
snapshot-capable volume/filesystem. Restore the complete matching set of files
to a writable data directory, then start one server and confirm `/health`.

Vault uploads are private API resources: `/api/media/*` and `/media-files/*`
remain protected by `X-Indexer-Token` when `INDEXER_AUTH_TOKEN` is configured.
Do not expose `ROLLCALL_MEDIA_DIR` through another unauthenticated static server.
The vault's current soft-delete behavior keeps a recovery copy in
`.vault-trash/`; include it in backups and remove it only under an explicit
retention policy.

To review deleted items older than 30 days without changing anything, run this
from the same environment as Rollcall:

```bash
node scripts/prune-vault-trash.js --older-than-days 30
```

After confirming the report and taking a backup, add `--apply` to permanently
remove eligible recovery copies and their metadata. Items whose recovery copy
is missing are reported and retained.

## Health and recovery

`GET /health` returns `200` only when the server is usable. When
`ROLLCALL_MEDIA_DIR` is configured, it also checks that directory and the
ArcFace sidecar; an unavailable dependency yields `503` and identifies the
failed check in `checks`.

| Symptom                                | Check                                                                 | Recovery                                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `checks.mediaDir: false`               | Confirm `ROLLCALL_MEDIA_DIR` exists and the process user can read it. | Correct the mount/path and ownership, then restart if the mount changed.                                                     |
| `checks.sidecar: false`                | Inspect `checks.sidecarError` and call the sidecar's own `/health`.   | Start or repair the `tgdl-faces` sidecar, or correct `ROLLCALL_SIDECAR_URL`.                                                 |
| Downloads work but faces do not appear | Check the Rollcall log for sidecar or `ffmpeg` failures.              | Restore sidecar connectivity; install `ffmpeg` when indexing videos outside the supplied container image; submit a new scan. |
| Profile downloads or Following fail    | Verify `TIKWM_API_KEY`, quota, and provider response.                 | Restore a valid key/quota or defer the scheduled refresh; per-video URL resolution does not use this paid listing API.       |
| Index is already running               | Poll `/api/media/index-status`.                                       | Let the active scan finish; download-triggered files are queued by the standalone server.                                    |

## Deployment checks

For a remote bind, set both `HOST` and `INDEXER_AUTH_TOKEN`; Rollcall refuses
to start on a non-loopback address without the token. Requests to
`/tiktok/*` and `/api/media/*` then need `X-Indexer-Token` (the browser UI
also uses its same-origin cookie for media elements).

After deployment, check all of the following:

```bash
curl -i http://127.0.0.1:8012/health
curl -i http://127.0.0.1:8012/api/media/index-status
curl -i -H 'X-Indexer-Token: replace-me' \
  http://127.0.0.1:8012/api/media/index-status
```

The first response should be `200` once the media directory and sidecar are
available. With token auth enabled, the second should be `401` and the third
should be `200`.
