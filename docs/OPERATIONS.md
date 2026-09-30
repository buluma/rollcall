# Operations

This guide covers the standalone server. Applications that embed Rollcall's
routes own their process lifecycle, but the data-directory rules still apply.

## Data ownership and backups

Run only one Rollcall process that can write a given `ROLLCALL_DATA_DIR`.
Rollcall stores durable metadata in `rollcall.sqlite` using SQLite transactions.
It does not coordinate multiple processes sharing the same directory; run only
one writer for a data directory.

Back up the complete data directory, including:

- `rollcall.sqlite` (all durable metadata) and `.rollcall/` face crops;
- `.media-thumbs/`;
- `rollcall.sqlite-wal` and `rollcall.sqlite-shm` when present;
- `.vault-trash/` for uploaded-item metadata's recovery files;
- the media directory itself when it sits beneath `ROLLCALL_DATA_DIR`.

Stop the writer before taking a filesystem-level backup, or use SQLite's
backup API / a snapshot-capable volume. Restore `rollcall.sqlite` and the
matching filesystem assets to a writable data directory, then start one server
and confirm `/health`.

Vault uploads are private API resources: `/api/media/*` and `/media-files/*`
remain protected by `X-Indexer-Token` when `INDEXER_AUTH_TOKEN` is configured.
Do not expose `ROLLCALL_MEDIA_DIR` through another unauthenticated static server.
The vault's current soft-delete behavior keeps a recovery copy in
`.vault-trash/`; include it in backups and remove it only under an explicit
retention policy.

To review deleted items older than 30 days without changing anything, run this
from the same environment as Rollcall:

```bash
bun scripts/prune-vault-trash.js --older-than-days 30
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

## New-media Inbox

The Inbox shows media with a known arrival time. Older media without arrival
provenance stays in Library or Vault until a later import records it. Opening an
Inbox item does not mark it reviewed; use the card action or **Mark displayed
items reviewed**. The Inbox has separate Library and Vault scopes. Vault items
require an unlocked Vault and are excluded from the public sidebar badge.
Review state persists in the media metadata store.

## Quality review

Quality review has a separate reviewed gate for unnamed person clusters. Marking
one reviewed removes it from the Review queue, but it remains in Unknown and
can be restored with the Review filter. The decision follows the matched
person through rescans. A newly formed cluster remains unreviewed. The Review
page also supports selecting displayed clusters for bulk merge into one person
or bulk deletion; these actions run one person at a time and stop on the first
error, reporting how many completed.
Manual merges pin the faces of both people to the retained person, including
people without source handles. If assignments change while clustering is
running, the scan retries clustering against the latest saved assignments
without repeating detection. This protects future merges; it cannot infer the
intended targets of merges already lost before this fix.

Deleting a person leaves the source media in place, so a later rescan can
recreate its cluster. Use **Mark reviewed** when the intent is to clear the
review queue without changing face data.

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

## Face-index table migration and recovery

The face index keeps its existing snapshot API, but faces, people, media
favorites, person favorites, and saved collections now live in separate
`rollcall_index_*` tables. A transaction migrates an existing SQLite JSON
snapshot on its first read. The original `json_store` row is retained as a
pre-migration recovery copy; older JSON imports retain their `.migrated` file.
Only changed entity rows are updated, and failed writes roll back together.

Routine reads select only the required tables. Person detail uses the
`rollcall_faces_person` expression index to fetch that person's detections;
this index is created automatically without changing the stored records.
Renames and JID links update one person row. Favorites, collections, and ignored
review pairs update only their own table or metadata, without reading or writing
face embeddings. Rebuilds, merges, and deletions that span people and faces still
use the complete snapshot. Selected reads use a transaction so their tables
come from one consistent database view.

Back up `rollcall.sqlite` with SQLite's backup API before deploying this storage
change. Include the media and crop directories as described above. The retained
snapshot is a recovery aid, not a live mirror: do not downgrade the server and
expect it to see changes made after migration. Restore a consistent pre-migration
backup to roll back, or export the current snapshot through
`sqliteStore.get('face-index')` before planning a downgrade.

Unreadable or corrupt storage raises `StorageError` instead of returning an empty
library. A failed read blocks subsequent writes and removals for that namespace
for the lifetime of the process. `/health` reports `checks.storage: false` after
such a failure. Stop the writer, back up the affected database, repair or restore
it, then restart and verify health. Do not clear storage to dismiss the error.

### Storage recovery CLI

Run `bun run storage:recovery --help` for the available commands. The tool opens
the source database read-only without loading the application storage module,
creating schema, or importing legacy files. It also works with Node when the
matching `better-sqlite3` addon is installed. Reports contain record locations
and counts, not stored JSON values. All outputs require a new filename and are
created with owner-only permissions.

```bash
bun run storage:recovery inspect --database ./data/rollcall.sqlite
bun run storage:recovery backup --database ./data/rollcall.sqlite --output ./rollcall-backup.sqlite
bun run storage:recovery export --database ./data/rollcall.sqlite --output ./face-index-export.json
```

Inspection checks SQLite integrity, JSON parsing, normalized table structure,
entity identifiers/order, and index vectors. Invalid active records cause a
nonzero exit. An invalid retained pre-migration face-index copy is reported as a
warning when normalized state is active. Backups use `VACUUM INTO` to include
committed WAL state in a standalone snapshot. Logical errors are preserved in a
backup for investigation; physical SQLite integrity failures stop the operation.
Export writes the current face-index snapshot only after inspection succeeds.

To correct logical corruption, provide a reviewed replacement JSON value for
the affected namespace. The tool copies the source, applies the replacement in
a transaction, and validates the complete candidate. It does not guess missing
records or discard corrupt entries automatically. Failed candidates are removed
while the source remains unchanged.

```bash
bun run storage:recovery repair --database ./data/rollcall.sqlite --namespace face-index --input ./reviewed-index.json --output ./rollcall-repaired.sqlite
bun run storage:recovery restore --database ./rollcall-backup.sqlite --output ./rollcall-restored.sqlite
bun run storage:recovery inspect --database ./rollcall-repaired.sqlite
```

`repair` replaces the `default` key unless `--key` is supplied. A face-index
replacement updates the normalized entity tables and retains the original
pre-migration copy. It must include all five entity arrays, including empty
favorites and collections, so missing sections cannot silently erase records.
`restore` requires a backup without active inspection errors
and produces a new candidate; it never overwrites the live database. Physical
SQLite damage requires a known-good backup or external SQLite salvage tooling.

Before installing a candidate, stop every writer and retain the current
database **together with its matching `-wal`, `-shm`, and `-journal` files**.
Move those old files aside as one recovery set so an old WAL cannot be replayed
against the replacement. Install the candidate as `rollcall.sqlite` with the
server user's ownership and write permission. Keep media, crops, thumbnails,
and vault trash consistent with the backup: these commands only handle metadata.
Restart the server to clear blocked namespaces, verify `/health`, and check the
affected API. Keep the original recovery set until the restored state is accepted.

## Shared sidebar changes

Edit `public/sidebar.html` and `public/auth-dialog.html`, then run
`bun run sidebar:sync` to update both standalone pages. `bun run sidebar:check`
fails if the generated sections drift. `public/sidebar.js` owns navigation,
authentication controls, queue counts, status polling, and polling cleanup.

CI runs the Node/Express HTTP contract under Node 20, 22, and 24. A separate Bun
job runs the full suite, cross-runtime parity checks, and coverage; browser smoke
checks exercise badges, authentication controls, status, and navigation on both
pages.

The browser suite also checks mobile drawers (outside taps and navigation),
desktop collapse persistence, viewport changes, and real Back/Forward navigation.
Outage cases intercept status/count requests with HTTP 503 and network failures,
then verify recovery and retention of the last successful counts. A controlled
browser clock checks polling across persisted `pagehide`/`pageshow` events,
including refresh on restoration and prevention of duplicate polling timers.

## Standalone HTTP policy

`lib/serverRoutes.js` defines the standalone health, authentication, vault, and
sidebar endpoints and the protected API/file mounts for both runtimes. Keep new
standalone endpoints there. Media and TikTok callbacks remain shared through
their existing router factories; embedded Express consumers retain those APIs.

`lib/httpTransport.js` owns JSON decoding, the 1 MiB JSON limit, and the common
result/cookie response contract. JSON bodies must be objects or arrays. Both
servers return JSON errors for malformed bodies (400), oversized decoded bodies
(413), and unsupported encoding (415), before route authentication. Compressed
JSON accepts gzip, deflate, and Brotli; multipart uploads retain Formidable's
existing streaming path and upload limits. Native request streams, listeners,
and static file delivery stay in the Express and Bun adapters.

## Incremental duplicate scans

Duplicate scans reuse SHA-256 hashes when a file's size, modification time,
and change time match the saved signature. Only new or changed content is
read, and new hashes are compared against the entire current library.
Exact matching does not decode images or extract video frames.

Hashes are checkpointed after 25 attempted files or two seconds of hashing,
whichever comes first, and at completion. Restarting an interrupted scan reuses
checkpointed hashes. A single file must finish hashing before a checkpoint;
up to the current batch can require reprocessing after an interruption.
Deleted files are removed from the cache. Files that change during hashing are
reported as failed and retried on a later scan.

Progress distinguishes cached, newly hashed, and failed files. Results show
recoverable bytes assuming one copy is kept per exact duplicate group, and
the selection bar shows the bytes selected for deletion. Legacy caches are
upgraded once to add size and change-time signatures; older completed reports
are invalidated and replaced by a new scan. Scans remain user-triggered.

## Import provenance

New uploads and downloads record arrival time separately from the original
media creation date, plus import method and a shared batch ID. Downloads retain
the source URL/account; uploads retain the original filename. Profile and
favorites runs include the batch ID in their history. Metadata refreshes and
repeat import hooks preserve the original import event.

The first complete filesystem scan establishes a baseline with unknown arrival
dates for legacy media. Later filesystem additions record first discovery time,
which is explicitly labeled in media details and is not a claim about when the
file was copied. Partial or unreadable directory scans do not establish a
baseline. Import details appear in the lightbox metadata panel on both pages.
The media-meta discovery-state key persists baseline initialization in SQLite.

## Reconciliation and operation history

Inspect the library in Maintenance before applying repairs. The preview lists
affected people, refuses an empty library, and must still match the current
files and assignments when applied. Repairs covering at least 25 percent of
tracked media require an additional confirmation. Each repair creates a
validated SQLite backup under `reconciliation-backups/` in the data directory
before removing missing references. Backups are retained for manual recovery.

Merges update only the two people and their faces. Their before/after snapshots
and favorite state are committed atomically with the merge in the
`operation-history` namespace. Maintenance shows the latest 50 operations;
stored history is retained across restarts. Undo controls and automatic
backup/history retention are still future work.

Similar shots compares fingerprints in a worker thread using a metric tree.
Only changed fingerprints are checkpointed; the latest completed results
persist across restarts. Results load in pages of 20 groups. Cancel stops
between media files or terminates the comparison worker; extracting an
in-flight video frame finishes before cancellation is observed.

Face clustering retries at most three times after concurrent edits. Further
changes stop the scan without overwriting those edits and leave new detections
eligible for the next run. The indexing status reports retry counts.
