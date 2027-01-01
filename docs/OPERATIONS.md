# Operations

This guide covers the standalone server. Applications that embed Rollcall's routes own their process lifecycle, but the data-directory rules still apply.

See the [user guide](USER_GUIDE.md) for media workflows and [contributing](CONTRIBUTING.md) for development details.

## Data ownership and backups

Run only one Rollcall process that can write a given `ROLLCALL_DATA_DIR`. Rollcall stores durable metadata in `rollcall.sqlite` using SQLite transactions. It does not coordinate multiple processes sharing the same directory; run only one writer for a data directory.

Back up the complete data directory, including:

- `rollcall.sqlite` (all durable metadata) and `.rollcall/` face crops;
- `.media-thumbs/`;
- `rollcall.sqlite-wal` and `rollcall.sqlite-shm` when present;
- `.vault-trash/` for uploaded-item metadata's recovery files;
- the media directory itself when it sits beneath `ROLLCALL_DATA_DIR`.

Stop the writer before taking a filesystem-level backup, or use SQLite's backup API / a snapshot-capable volume. Restore `rollcall.sqlite` and the matching filesystem assets to a writable data directory, then start one server and confirm `/health`.

Vault uploads are private API resources: `/api/media/*` and `/media-files/*` require a valid token or browser session when app authentication is configured. Do not expose `ROLLCALL_MEDIA_DIR` through another unauthenticated static server. The vault's current soft-delete behavior keeps a recovery copy in `.vault-trash/`; include it in backups and remove it only under an explicit retention policy.

Deleted Vault files are kept for `ROLLCALL_VAULT_TRASH_DAYS` (7 by default), which the Vault trash page also shows. Recordings that Rollcall removes by itself are kept for 1 day (see below). By default Rollcall never empties the trash by itself; **Empty trash** and **Delete permanently** on that page do it by hand.

Set `ROLLCALL_VAULT_TRASH_CLEANUP=true` to let the running server delete older files for good, without a restart or a pause. It checks one minute after it starts and then every hour. A file found past its keep time waits 12 more hours, so it is gone within about a day, also when Rollcall restarts in between or was off for a while. The wait is there for a wrong system clock: one that is set right within 12 hours deletes nothing, but one that stays wrong for longer cannot be told from the real time. The cleanup keeps files whose recorded deletion time makes no sense (in the future, before the upload, or in another unit) and records whose recovery copy is missing; both can be removed on the Vault trash page. It does not run when `ROLLCALL_VAULT_TRASH_DAYS` is not a whole number of days above zero, and logs a warning at startup instead.

Each run that deletes something logs one line with the number of files and their size. A file that cannot be removed stays in the trash with its record and is tried again about every 12 hours, while the others still go. With `ROLLCALL_NTFY_URL` set, a run that fails sends one alert per problem, without file names.

**Photo set** on a video in the trash picks photos for you to review, like **Make photo set** in the viewer, and saves the ones you keep to the Vault. The video stays in the trash with the same keep time. The set is lost when the video is restored or deleted for good, or when Rollcall restarts. With `ROLLCALL_VAULT_TRASH_PHOTOS` on (below), the cleanup does not delete a video while its photos wait for review, except one whose photos were dealt with before, and once you saved some it adds no others.

`ROLLCALL_VAULT_TRASH_PHOTOS` sets how many photos, up to 6, are saved to the Vault from each video in the trash before it goes; `0` (the default) saves none. It starts once a video is within one day of `ROLLCALL_VAULT_TRASH_DAYS` or past it, at the same hourly check, and handles one video at a time behind photo sets and imports. A photo is left out when a file in the media directory has the same bytes, or an image hash that differs in at most 3 of 64 bits. That comparison uses the hashes stored by the last **Similar shots** scan, so a nearly identical picture that has not been scanned is not recognized and the photo is saved as well; run a scan first for the best result. Photos made from the same video earlier are always compared.

This setting and `ROLLCALL_VAULT_TRASH_CLEANUP` are independent. With only the photos on, Rollcall saves photos and deletes nothing. With both on, the cleanup (and `scripts/prune-vault-trash.js`, which must run with the same setting) keeps every video until its photos were saved, all turned out to be duplicates, or none were found. When the sidecar is away or saving fails, Rollcall tries again after 1 hour, then 2, 4 and so on up to a day. A video that cannot be read is tried 5 times and then stays until you restore it or delete it on the trash page; restoring and deleting it again starts over. With `ROLLCALL_NTFY_URL` set, one alert with only counts is sent once videos stay past their keep time for either reason. A value that is not a number saves no photos and keeps all videos, with a warning at startup. **Delete permanently** and **Empty trash** never wait and save no photos. The account of a video is kept with it when it is deleted, so photos of videos deleted by an older version have no account.

### Old Hentai-Park recordings

Hentai-Park sends its full recordings to the Vault, which can fill the disk within days. Set `ROLLCALL_VAULT_RECORDINGS_START_GB` and `ROLLCALL_VAULT_RECORDINGS_STOP_GB` (for example `100` and `90`) to have Rollcall remove the oldest ones. Once they take up more than the start mark, it moves the ones that were added to the Vault first to the trash, until they are at or below the stop mark. A GB is 1024³ bytes, as in the app. Both are unset by default, which is off. It also stays off, with a warning at startup, when only one is set, one is not a number above 0, the stop mark is not below the start mark, or `ROLLCALL_VAULT_TRASH_CLEANUP` or `ROLLCALL_VAULT_TRASH_PHOTOS` is off: without those it would only fill the trash, or delete videos without saving photos.

**These videos are in no backup and are deleted for good.** See what would go before you switch it on. This changes nothing and prints totals only:

```bash
bun scripts/recording-cleanup-report.js --start-gb 100 --stop-gb 90
```

- **Which videos:** active Vault videos whose original name is exactly what Hentai-Park calls its uploads, `hp-<label>-<10 hex digits>-<4 digits>-<number>.<ext>`. Anything else is neither counted nor removed, also when its name starts with `hp-`. The report says how many of those there are.
- **What stays:** favourites count towards the total but are never removed; Rollcall looks again right before every move. Being in an album does not protect a video. A restored video is left alone for 30 days: by then everything around it has been replaced several times, so there was time to make it a favourite, but a forgotten one does not take up space forever. A video with a photo set that waits to be saved is left alone until that is saved or discarded, and one without a usable date for good.
- **In the trash:** they are kept for 1 day instead of `ROLLCALL_VAULT_TRASH_DAYS`, which the trash page, the cleanup and `scripts/prune-vault-trash.js` all go by. With the cleanup's 12 hour wait, a video can be restored for at least 36 hours and is gone after about 49, or later when its photos take longer. Files you delete by hand keep the normal time.
- **Photos first:** their photos are saved right away, one video at a time behind photo sets, imports and exports, and none is deleted before that is done. When Hentai-Park already sent photos of a recording (`hp-<label>-<same 10 hex digits>.mp4`) and at least one is still in the Vault, its videos get no others. That goes for every trashed recording, also those deleted by hand.
- **How it runs:** it checks one minute after a start and then every 10 minutes, and moves 5 videos at a time with a pause after each. It waits while a face scan, face grouping, upload, photo set, import, duplicate or similar shots scan, or media check runs, also between batches, and goes on at a later check. A restart in the middle does no harm: it goes on to the stop mark, and a video whose move was cut off is put back first. The disk space is free once the videos have left the trash.

Every check that moved something logs one line with counts and sizes. With `ROLLCALL_NTFY_URL` set, it sends one alert per problem: when videos cannot be moved, when it stops with an error, and when what must stay is more than the stop mark by itself. In the last case new recordings are removed soon after they arrive, so remove some favourites or raise the marks. To switch it off, unset both marks and restart; what is in the trash by then still goes after its day, unless you restore it. If you switch off `ROLLCALL_VAULT_TRASH_PHOTOS` as well, those whose photos were not saved yet stay until you restore them or delete them on the trash page.

#### By age, with a copy in Telegram

Set `ROLLCALL_VAULT_RECORDINGS_HOURS` (for example `48`) to give each new recording that many hours in the Vault. One that is no favourite by then goes to the trash, with the same rules for what stays, how long it is kept there and the photos that are saved first. It works with or without the size marks and needs the same two settings. With the marks set as well, a busy day can still remove a recording before its hours are over.

- **Only new ones:** the hours count for recordings added after the setting was switched on. Older ones are left to the size marks. Switching it off and on again starts over; another number of hours does not.
- **A notice a day:** with `ROLLCALL_NTFY_URL` set, one message a day says how many recordings go within the next day, and none is sent when there are none. It has normal priority, and no names.

Set `ROLLCALL_VAULT_RECORDINGS_TELEGRAM` to a chat (`me` for Saved Messages, an `@username`, or a numeric id from `GET /api/telegram/chats`) to have a copy of each recording sent there before it is deleted. It applies to all recordings that Rollcall moves to the trash from then on, by age or by size, but not to files deleted by hand. It needs Send to Telegram (below).

- **No copy, no deletion:** a recording stays in the trash until Telegram accepted it. The cleanup and `scripts/prune-vault-trash.js` go by that also when the setting is removed later. **Delete permanently** and **Empty trash** never wait, and send nothing.
- **Already in Telegram:** Hentai-Park sends the full video of some recordings to Telegram itself. Once Telegram and the Vault have every part of one, it says so (`POST /api/media/vault/telegram-copies`), and Rollcall sends no second copy. That video may be in another chat than this one. Whatever Hentai-Park did not confirm is sent as usual.
- **When something is wrong:** Rollcall alerts at once when it is signed out or cannot post to the chat, and otherwise once recordings stay past their keep time. A file that Telegram refuses is tried again after 1 hour, then 2, 4 and so on up to a day, while the others still go. Recordings that stay take up space, so do not leave this unsolved.
- **How it sends:** one message per recording, checked every 10 minutes, with the name Hentai-Park gave it as the caption. Sends that you start go first. A restart in the middle of one can send that recording twice.
- **What it costs:** every copy is an upload of the full file, so watch a metered connection. Telegram's chats are not end-to-end encrypted, and everyone in the chat sees the recordings. Copies are sent while the Vault is locked too, as this setting is the permission for it.
- **A wrong value** or missing Telegram setup switches the whole cleanup of recordings off, with a warning at startup, rather than deleting without copies.

To see what to expect, without changing anything:

```bash
bun scripts/recording-cleanup-report.js --hours 48
```

### Cleaning up by hand

Trash files are in no backup unless you back up `.vault-trash/` yourself, so review the first run before switching the cleanup on, and remove any scheduled job that runs the script below afterwards. To review what is older without changing anything, run this from the same environment as Rollcall:

```bash
bun scripts/prune-vault-trash.js
```

After confirming the report and taking a backup, add `--apply` to permanently remove eligible recovery copies and their metadata. Items whose recovery copy is missing are reported and retained; they can be removed on the Vault trash page, like files whose deletion time makes no sense. The script exits with status 1 when a file could not be deleted. Pass `--older-than-days` only to use another age for one run, since the page keeps promising the configured one. That age then also counts for recordings that Rollcall removed by itself.

For quick Vault deletes, keep `ROLLCALL_DATA_DIR` and `ROLLCALL_MEDIA_DIR` on the same disk (and in one container mount): deleting and restoring then only renames a file, however large it is. Otherwise Rollcall copies it, and answers nothing else until the copy is done.

## Send to Telegram

Setting `ROLLCALL_TELEGRAM_API_ID` and `ROLLCALL_TELEGRAM_API_HASH` (from my.telegram.org) turns on **Send to Telegram**; `ROLLCALL_TELEGRAM_DESTINATION` picks the chat and defaults to Saved Messages (`me`). It also needs `ROLLCALL_SESSION_SECRET`. A half-set or malformed value stops the server at startup. With neither set the feature is hidden and `/api/telegram/*` answers 404, except `GET /api/telegram/status`, which reports `configured: false`.

The owner signs in once under **Maintenance → Telegram** with phone number, login code and, if the account has one, the two-step verification password. This is Rollcall's own session, separate from tgdl's and Hentai-Park's; reusing another program's session gets it revoked with `AUTH_KEY_DUPLICATED`. Telegram usually sends the code as a message from “Telegram” inside the account's Telegram apps, not by SMS; the form says where it went (app, SMS, call, login email or Fragment) and offers **Send another way** when Telegram has one. An account that Telegram asks to add a login email first gets no code until one is added under Settings → Privacy and Security → Login Email in an official app. When no code arrives (Telegram can hold codes back after repeated requests while still reporting them sent), **Sign in with a QR code instead** shows a code to scan in Telegram on the phone under Settings → Devices → Link Desktop Device; no login code is sent, the QR code renews itself every 30 s or so, and the two-step verification password is asked for afterwards if set. Codes and passwords are used once and never stored or logged. **Disconnect Telegram** logs the session out on Telegram and deletes it; when Telegram cannot be reached the local copy is still deleted, and the session should then be ended under Telegram's Settings → Devices.

The session is sealed with AES-256-GCM under a key derived from `ROLLCALL_SESSION_SECRET` and kept in `.telegram-session` (mode 0600) in the data directory, not in `rollcall.sqlite`, so the storage-recovery and reconciliation backups never contain it. Leave `.telegram-session` and the `.telegram-spool/` temp directory out of filesystem backups too. Rotating `ROLLCALL_SESSION_SECRET` makes the stored session unreadable; sign in again afterwards and end the old session under Devices.

Sends are queued in SQLite (`telegram-jobs`) and run one job at a time, so a restart resumes where it stopped without re-sending what Telegram accepted. Photos and videos go in albums of up to 10, each file with its own caption (person and handle, then the TikTok link or file name, at most 1024 characters). Videos go as streamable MP4; one whose index is not at the front is remuxed with `ffmpeg -c copy -movflags +faststart` into `.telegram-spool/` first, which is emptied after each album and on startup. JPEG and PNG up to 10 MiB go as photos, other images as documents. Files over 2000 MiB are skipped. Each send is retried 3 times with 2, 4 and 8 s backoff; `FLOOD_WAIT` waits the time Telegram asks for, up to an hour. A revoked session fails the job and signs out. Files already sent are remembered (`telegram-sent`) and skipped when sent again. Local copies are kept. While the Vault is configured and locked, nothing can be sent, except copies of recordings (see above).

**Auto-send** (RC-115) is opted into per person with **✈ Auto-send** on the person page and kept in the `telegram-auto-send` namespace. Every download whose TikTok handle (post author or source account) belongs to an opted-in person (its identity handle, a handle merged into it, or one its faces came from) is queued as one job through the same queue. While the Vault has no people it goes straight away. While it has people, the post first waits in `telegram-auto-pending` until the face indexer has processed all of its files, because indexing moves a file into the Vault when a vaulted person's face is in it; the Vault is checked again then and once more just before upload. A waiting post whose indexing never completes is not sent; at startup, waiting posts older than a day are dropped and the rest are sent if the Vault has no people. Face clustering never decides it, so handle-less uploads are not auto-sent. People in the Vault cannot be opted in, and a download that became a Vault item is skipped. Switching it on sends nothing already in the library. Downloads that arrive while Telegram is signed out are not queued later; the server logs `telegram.autoSendNotConnected` instead. A person merged into another keeps the target's setting.

Each opted-in person can also name the chat their posts go to (RC-118, from Hentai-Park HP-133), picked from `GET /api/telegram/chats`: Saved Messages plus every dialog the signed-in account can post to (users, groups where it may send media, channels it created or may post in). The list is fetched on its own short-lived connection and cached for 5 minutes (`?refresh=1` skips the cache). `PUT /api/telegram/persons/:id/auto-send/destination` with `{"destination": "<chat id>"}` sets it and `null` goes back to `ROLLCALL_TELEGRAM_DESTINATION`; only ids in the list are taken. There is no allow-list: any signed-in session can pick any of the account's chats. The chat is stored on each queued job, so retries and restarts keep it; a numeric id is resolved on the upload connection, fetching the dialog list once if that connection has not seen the chat yet. A post that belongs to two opted-in people goes once, to the first with a chat picked. Manual sends still go to `ROLLCALL_TELEGRAM_DESTINATION`.

A lost connection does not hold anything up: an upload that gets nothing across for 5 minutes is closed and tried again, up to three times. After that a job fails with the reason, and copies of trashed recordings start over in the next round, within 10 minutes. The log then says `telegram.stalled` or `Recordings are not copied to Telegram: TELEGRAM_UNREACHABLE`. When Telegram slows an account down, `telegram.throttled` says how often and how long it asked to wait for each message; such waits do not count as a lost connection.

## Health and recovery

`GET /health` returns `200` only when the server is usable. When `ROLLCALL_MEDIA_DIR` is configured, it also checks that directory and the ArcFace sidecar; an unavailable dependency yields `503` and identifies the failed check in `checks`.

| Symptom                                | Check                                                                 | Recovery                                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `checks.mediaDir: false`               | Confirm `ROLLCALL_MEDIA_DIR` exists and the process user can read it. | Correct the mount/path and ownership, then restart if the mount changed.                                                     |
| `checks.sidecar: false`                | Inspect `checks.sidecarError` and call the sidecar's own `/health`.   | Start or repair the `tgdl-faces` sidecar, or correct `ROLLCALL_SIDECAR_URL`.                                                 |
| Downloads work but faces do not appear | Check the Rollcall log for sidecar or `ffmpeg` failures.              | Restore sidecar connectivity; install `ffmpeg` when indexing videos outside the supplied container image; submit a new scan. |
| Profile downloads or Following fail    | Verify `TIKWM_API_KEY`, quota, and provider response.                 | Restore a valid key/quota or defer the scheduled refresh; per-video URL resolution does not use this paid listing API.       |
| Index is already running               | Poll `/api/media/index-status`.                                       | Let the active scan finish; download-triggered files are queued by the standalone server.                                    |

## Deployment checks

For a remote bind, set `HOST` and configure either `INDEXER_AUTH_TOKEN` or browser password auth (`ROLLCALL_AUTH_PASSWORD_HASH` plus `ROLLCALL_SESSION_SECRET`). The server refuses an unauthenticated non-loopback bind. Protected API and media routes accept a valid token or browser session; session mutations also require CSRF validation. When browser password auth is configured, the `indexer_token` cookie is ignored and the UI clears any token stored in the browser; token clients must send `X-Indexer-Token`. The supplied Compose file requires `INDEXER_AUTH_TOKEN` even if browser auth is enabled.

After deployment with token auth configured, check all of the following:

```bash
curl -i http://127.0.0.1:8012/health
curl -i http://127.0.0.1:8012/api/media/index-status
curl -i -H 'X-Indexer-Token: replace-me' \
  http://127.0.0.1:8012/api/media/index-status
```

The first response should be `200` once the media directory and sidecar are available and storage is healthy. With token auth enabled, the second should be `401` and the third should be `200`.

## Regenerate portraits without reindexing

On a person’s page, choose **More actions → Regenerate portrait**. This refreshes only that person. If you pinned a cover, open **Review faces** and click **★ Cover** to return to automatic selection first. You can follow or cancel the job in Maintenance.

In **Maintenance → People portraits**, unlock the Vault if configured, choose **All people** or **One person**, then select **Regenerate portraits**. Rollcall stays online. The job runs in the indexer process and waits during face indexing and queued imports. You can leave Maintenance and return to check progress. Cancel discards unpublished work and keeps completed portraits. A server restart ends the job. Only one refresh runs at once.

The refresh includes Vault media and skips pinned covers. It checks each person again before publishing so changes to face assignments or a newly pinned cover take precedence. A skipped or failed portrait can be retried by choosing that person after correcting any missing source files.

For the **offline CLI** only, stop the indexer and any other writers and back up the data directory as described above. With the same `ROLLCALL_DATA_DIR` and `ROLLCALL_MEDIA_DIR` as the server, run `bun scripts/regenerate-portraits.js` to count eligible people. Add `--person person_…` to scope the command to one stored person ID. Only `--apply` rebuilds the JPEGs and fills missing portrait scores. With Compose, use `docker compose run --rm --no-deps indexer bun scripts/regenerate-portraits.js` with the same options while the indexer is stopped.

This local administrator command includes Vault media. It uses stored face boxes, embeddings and video timestamps, so the original files must still match the index. It does not call the detection service, reassign faces, or change favorites. Missing landmarks get a neutral angle score. People with pinned covers, manually linked thumbnails or unsupported crop paths are skipped.

The dry run checks index eligibility only. On apply, FFmpeg reads video frames and Rollcall stages each person's crops before replacing them. A missing or unreadable source leaves that person's portraits alone and results in a nonzero exit. Correct the source and rerun. An interrupted run can leave partially replaced JPEGs, so rerun before restarting the indexer or restore the matching data backup.

## Limit the faces per person

An account collects every face in its own posts, so a few people can hold most of the index, which every scan reads and writes as a whole. `ROLLCALL_MAX_FACES_PER_PERSON` sets how many faces of one person stay in the index after a scan; `0` (the default) keeps them all.

What stays: every file, the person it belongs to, the number of faces that were found, covers, and the **Has faces** filter. What goes: the record and the crop of each face over the limit, and the small picture of its moment in a video. Kept first are the face behind the cover and faces that someone moved, merged or confirmed, then the clearest face of each file. A fifth of the places is for other people who turn up in at least two files, so that they can still be split off; split off those you want to keep before you set a low limit. A merge can go over the limit until the next scan.

To introduce a limit on an existing index:

1. Back up the database, as described above. Faces that are gone come back only by scanning their files again.
2. Count what would go: `bun scripts/limit-faces.js --limit 100`, with the same `ROLLCALL_DATA_DIR` and `ROLLCALL_MEDIA_DIR` as the server. This writes nothing.
3. Add `--apply`. The server can keep running: it does one person at a time and can be stopped and run again.
4. Set `ROLLCALL_MAX_FACES_PER_PERSON=100` and recreate the `indexer` container. Setting it without step 3 makes the next scan do all of this at once, and nothing else gets a turn meanwhile.

The database file keeps its size, as SQLite uses the free space again. Removing the setting stops the limit, but does not bring faces back. A version without this setting reads the index as it is, but then shows files without a kept face under **No faces** and the lower number of faces.

## Face-index table migration and recovery

The face index keeps its existing snapshot API, but faces, people, media favorites, person favorites, and saved collections now live in separate `rollcall_index_*` tables. A transaction migrates an existing SQLite JSON snapshot on its first read. The original `json_store` row is retained as a pre-migration recovery copy; older JSON imports retain their `.migrated` file. Only changed entity rows are updated, and failed writes roll back together.

Routine reads select only the required tables. Person detail uses the `rollcall_faces_person` expression index to fetch that person's detections; this index is created automatically without changing the stored records. Renames and JID links update one person row. Favorites, collections, and ignored review pairs update only their own table or metadata, without reading or writing face embeddings. Deleting media and rejecting a face read and write only those faces and the people they belong to. Rebuilds and other changes that span people and faces still use the complete snapshot, but only write the rows that changed. Selected reads use a transaction so their tables come from one consistent database view.

Back up `rollcall.sqlite` with SQLite's backup API before deploying this storage change. Include the media and crop directories as described above. The retained snapshot is a recovery aid, not a live mirror: do not downgrade the server and expect it to see changes made after migration. Restore a consistent pre-migration backup to roll back, or export the current snapshot through `sqliteStore.get('face-index')` before planning a downgrade.

Once the migrated index is trusted, the retained copy can be removed to shrink the database. Stop the server, take a backup, confirm that `rollcall_index_metadata` has its row, then run `DELETE FROM json_store WHERE namespace = 'face-index' AND key = 'default'` followed by `VACUUM`. Never remove it from a database that has not been migrated: there it is the only copy.

Unreadable or corrupt storage raises `StorageError` instead of returning an empty library. A failed read blocks subsequent writes and removals for that namespace for the lifetime of the process. `/health` reports `checks.storage: false` after such a failure. Stop the writer, back up the affected database, repair or restore it, then restart and verify health. Do not clear storage to dismiss the error.

### Storage recovery CLI

Run `bun run storage:recovery --help` for the available commands. The tool opens the source database read-only without loading the application storage module, creating schema, or importing legacy files. It also works with Node when the matching `better-sqlite3` addon is installed. Reports contain record locations and counts, not stored JSON values. All outputs require a new filename and are created with owner-only permissions.

```bash
bun run storage:recovery inspect --database ./data/rollcall.sqlite
bun run storage:recovery backup --database ./data/rollcall.sqlite --output ./rollcall-backup.sqlite
bun run storage:recovery export --database ./data/rollcall.sqlite --output ./face-index-export.json
```

Inspection checks SQLite integrity, JSON parsing, normalized table structure, entity identifiers/order, and index vectors. Invalid active records cause a nonzero exit. An invalid retained pre-migration face-index copy is reported as a warning when normalized state is active. Backups use `VACUUM INTO` to include committed WAL state in a standalone snapshot. Logical errors are preserved in a backup for investigation; physical SQLite integrity failures stop the operation. Export writes the current face-index snapshot only after inspection succeeds.

To correct logical corruption, provide a reviewed replacement JSON value for the affected namespace. The tool copies the source, applies the replacement in a transaction, and validates the complete candidate. It does not guess missing records or discard corrupt entries automatically. Failed candidates are removed while the source remains unchanged.

```bash
bun run storage:recovery repair --database ./data/rollcall.sqlite --namespace face-index --input ./reviewed-index.json --output ./rollcall-repaired.sqlite
bun run storage:recovery restore --database ./rollcall-backup.sqlite --output ./rollcall-restored.sqlite
bun run storage:recovery inspect --database ./rollcall-repaired.sqlite
```

`repair` replaces the `default` key unless `--key` is supplied. A face-index replacement updates the normalized entity tables and retains the original pre-migration copy. It must include all five entity arrays, including empty favorites and collections, so missing sections cannot silently erase records. `restore` requires a backup without active inspection errors and produces a new candidate; it never overwrites the live database. Physical SQLite damage requires a known-good backup or external SQLite salvage tooling.

Before installing a candidate, stop every writer and retain the current database **together with its matching `-wal`, `-shm`, and `-journal` files**. Move those old files aside as one recovery set so an old WAL cannot be replayed against the replacement. Install the candidate as `rollcall.sqlite` with the server user's ownership and write permission. Keep media, crops, thumbnails, and vault trash consistent with the backup: these commands only handle metadata. Restart the server to clear blocked namespaces, verify `/health`, and check the affected API. Keep the original recovery set until the restored state is accepted.

## Reconciliation and operation history

Inspect the library in Maintenance before applying repairs. The preview lists affected people, refuses an empty library, and must still match the current files and assignments when applied. Indexed files in folders that no longer contain any media are listed separately as folders with no media and are left out of the repair. Choose **Include removed folders** and confirm only when those folders were removed on purpose; the preview is inspected again with them included, and a repair includes them only when the preview it applies did. A partial media scan, an unreadable indexed path, or an empty library still blocks every repair. Repairs covering at least 25 percent of tracked media require an additional confirmation. Each repair creates a validated SQLite backup under `reconciliation-backups/` in the data directory before removing missing references. Backups are retained for manual recovery.

Merges update only the two people and their faces. Their before/after snapshots and favorite state are committed atomically with the merge in the `operation-history` namespace. Maintenance shows the latest 50 operations; stored history is retained across restarts. Undo controls and automatic backup/history retention are still future work.

Similar shots compares fingerprints in a worker thread using a metric tree. Only changed fingerprints are checkpointed; the latest completed results persist across restarts. Results load in pages of 20 groups. Cancel stops between media files or terminates the comparison worker; extracting an in-flight video frame finishes before cancellation is observed.

The same scan also suggests cropped, mirrored and visibly edited copies, which the fingerprint cannot see. Each file's stored smart-search (CLIP) vector proposes its closest few files of the same type, and only those pairs are aligned and compared, using the cached 480px thumbnails. Files without a stored vector are compared by fingerprint only, so run the scan again once smart search has indexed new media. Every result is a suggestion for review: exact duplicates are still decided by SHA-256 alone.

For photos taken in a row, **Suggest which to keep** scores one group on request, one photo at a time, and stops when the page is left. The photo that shows the most faces wins, then the one that cuts off the fewest, then the clearly sharpest, then the clearly better exposed; otherwise the result is a tie. Copies and videos do not take part. Scores are stored and reused until the file or the scoring version changes. If the face sidecar cannot be reached, the photos are reported as not compared. A photo chosen by hand is stored per photo, so it survives restarts and new scans for as long as that photo is in a group. Suggestions and choices never delete, move or select a file.

Face clustering retries at most three times after concurrent edits. Further changes stop the scan without overwriting those edits and leave new detections eligible for the next run. The indexing status reports retry counts.

Every run reads and writes the whole face index, however few files it is for, and holds up everything else meanwhile. So after a run for uploads, imported photos or restored files, the next one waits four times as long as that run took, at most 3 minutes, and takes all files that arrived in between. Their faces appear that much later. The first files after a quiet time are indexed at once, and so is a scan started in the browser. Waiting files are kept in memory: after a restart they need a scan.

Files whose indexing fails for a reason that may pass, such as an unreachable sidecar, are retried automatically: after one minute, then with doubling waits up to 30 minutes. This covers downloads, uploads, Vault restores and scans. The waiting list is kept in memory, so after a restart run **Scan & index media** to pick those files up.

## Video lengths

Search filters by video length. TikTok reports it for downloads; the standalone server reads it with `ffprobe` for other videos, starting a minute after startup and then every 10 minutes for new files. The first run on an existing library covers every such file, at roughly 0.1 s each on a Raspberry Pi 5. Lengths are stored with the media metadata. A file `ffprobe` cannot read is marked and not tried again; a timeout or a missing `ffprobe` is logged and retried.

## Card pictures

Media cards show the whole frame of a photo or video. These pictures are kept in `.media-thumbs/`, apart from the square 480 px thumbnails, which smart search and the outdoors filter keep using. Until a file has its picture, its card shows the square thumbnail.

A video shows the frame at 10% of its length. It shows another moment only when that frame is too dark, bright or even to show anything, or when it shows no face and another of ten moments does. Looking for faces needs the sidecar. While that is away, videos get the frame at 10% and are looked at again once it is back.

The work runs in rounds of up to 8 minutes, every 10 minutes, one file at a time and newest first. It waits for thumbnail vectors, face indexing, photo sets, photo imports and similar-shots scans; `ROLLCALL_SCENE_HOURS_UTC` (below) also applies to it. Pictures are kept, so a restart loses at most the one being made. A file that cannot be read three times is left alone until it changes or Rollcall restarts. The picture of a deleted file goes in the next round. Each round that did something logs one line that starts with `card pictures:`.

Set `ROLLCALL_CARD_PICTURES=false` and recreate the `indexer` container to go back to the square thumbnails. The pictures stay on disk, and those of deleted files are still removed.

## Extra search pictures of long videos

Smart search looks at one thumbnail per video. With `ROLLCALL_SCENE_SEARCH=store`, Rollcall also prepares up to 8 pictures of other scenes for each video over 60 seconds, or 12 above 10 minutes. It stores each picture's CLIP vector and time in the `clip-scenes` namespace, never the picture itself. Search results stay the same.

With `ROLLCALL_SCENE_SEARCH=search`, Rollcall prepares the pictures in the same way and smart search uses them. A video then ranks by its thumbnail or by its best extra picture minus 0.01, whichever is higher; without the 0.01, long videos would crowd out other files. Such a result has a time button that opens the video at that scene. In every other search and on every other page nothing changes. The vectors are kept in memory, about 35 MB at the most.

To compare one search with and without the pictures, open it in the Library, Vault or Search page and add `&scenes=0` to the address, for example `/library?search=red+dress&smart=1&scenes=0`. It stays in the address while you search on that page; remove it to use the pictures again. The API takes the same parameter: `/api/media/media-list?smart=1&search=red+dress&scenes=0`.

The work runs in rounds of up to 8 minutes, every 10 minutes, one video at a time at low priority. A round starts only when every thumbnail has its vector, so `ROLLCALL_CLIP_SEARCH` must stay on. It waits for thumbnail vectors, face indexing, photo sets, photo imports and similar-shots scans, and goes on after them; the video being read is then done again in a later round. It stops when the sidecar does not answer. Finished videos are kept, so a restart loses at most the video being read. A video that cannot be read three times is left alone until it changes or Rollcall restarts. Each round that did something logs one line that starts with `scene pictures:`.

While Hentai-Park records, it can ask for photos most of the time, which leaves little for this work. `ROLLCALL_SCENE_HOURS_UTC` names hours in which photo imports and exports do not hold it up, from the first hour until the second one starts: `20-3` is 20:00 to 03:00, `0-24` is always. The hours are in UTC, the clock of the container. Those photos take longer meanwhile. Everything else still goes first.

After changing a setting, recreate the `indexer` container. `store` gives the old search results back and keeps preparing pictures; `off` stops that too. The rows stay, and those of deleted files are still removed. Before going back to a version without this setting for good, stop Rollcall and remove the rows, because that version does not clean them up: `DELETE FROM json_store WHERE namespace = 'clip-scenes'`.

## Media integrity checks

In Maintenance, choose **Check now** or save an off (default), daily or weekly schedule. Saving sets the first due time one or seven days ahead and captures the SHA-256 checkbox. Later runs keep the server's local time of day from when the schedule was saved, even after a late run. The standalone server checks once per minute, runs one overdue check after restart and defers a due check, until a later minute, while another check, face indexing, the download indexing queue, or a CLIP or OCR backfill round runs. Cancel stops at the next directory, file or hash chunk. SQLite stores the schedule, observed sizes and modification times, and the last completed report. Observations are kept for files seen in the last check and for files under a folder that check could not read. Failed or cancelled checks retain that report. The status shows counts and the first 100 entries of each finding.

Set `ROLLCALL_NTFY_URL` to an ntfy topic URL to be told about losses without opening Maintenance. After any scheduled or manual check, Rollcall sends one high-priority alert when files are newly missing or when storage it could read before is now offline or unreadable, and one for each check that stops with an error; cancelled checks send nothing. Known losses are remembered in SQLite (`integrity-alerted`), so they are not repeated, and an alert that could not be delivered is sent again after the next check. The first check after turning this on reports everything already missing. Alerts carry counts only, never file or folder names, because a name could belong to a Vault item. A malformed URL stops the server at startup.

Checks read originals without importing or editing them. A size or timestamp difference from the previous observation, or a difference from a recorded Vault size, indicates change. Changed files are reported on every check until you choose **Accept current versions**, which records their current size and modification time as the new reference without reading or modifying the files. Optional verification streams files with a SHA-256 digest recorded on Vault upload or adoption. Only a stable read with a different digest confirms a mismatch. Other files remain unverified unless flagged separately. A check cannot establish whether an original was already damaged at ingestion. Restore damaged originals from a known good backup.

The current library has one media root and no archive registry. Checks look for missing index, metadata and active Vault paths. An absent or empty expected folder with no sibling media is treated as potentially offline, including a folder whose last file was deleted. A file that disappears during a check while its folder stays readable is missing if it is still indexed when the check ends, and is otherwise omitted. A different mounted volume containing other media cannot be distinguished reliably. Verify mounts manually. Partial scans and unreadable indexed paths block reconciliation. Indexed files in folders with no media are left out of a repair unless you include them, as described under reconciliation above. **Preview reconciliation** inspects again and requires the usual confirmation before removing eligible index references. No repair runs on a schedule.

When a Vault password is configured, unlock it to use the controls and view reports. Locking clears displayed findings and progress. The server can continue checking in the background. Use **Refresh checks** after unlocking.
