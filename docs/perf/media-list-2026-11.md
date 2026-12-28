# Library pagination baseline

Measured on Heimdal on 2026-11-26 using the instrumented Rollcall source based on `7dd750b`, Bun 1.4.5, and the same local ext4 filesystem on NVMe as the live media directory. The benchmark server ran in a temporary container with a read-only media mount, a writable SQLite snapshot, no external network, and CLIP/OCR backfill disabled. Index status reported idle at the start. The scanner saw 9,760 files and the default Library query returned 7,860 visible files with the Vault locked. The benchmark used container loopback and therefore excludes the reverse proxy, thumbnails, and browser rendering.

With `ROLLCALL_TIMING=1` on the benchmark server, run:

```sh
bun scripts/bench-media-list.js --url http://127.0.0.1:8012 --limit 60 --offsets 0,60,120 --runs 30
```

For an authenticated endpoint, supply `INDEXER_AUTH_TOKEN` through the environment. The script issues serial GETs, discards three warm-ups for each offset and times through JSON decoding. The table reports client median and p95 plus the server phase medians for the same 30 measured samples. Metadata includes the scanner's metadata lookup, ordering and enrichment. Route filtering includes Vault decoration, filtering and sorting. Response includes the page slice and synchronous `res.json` work, including serialization and handing the response to the server adapter.

| Offset | Client median | Client p95 | Walk median | Metadata median | Route filter median | Response median | Median scan share |
| -----: | ------------: | ---------: | ----------: | --------------: | ------------------: | --------------: | ----------------: |
|      0 |      183.0 ms |   200.4 ms |    97.77 ms |        47.42 ms |            29.58 ms |         0.19 ms |             83.0% |
|     60 |      186.7 ms |   205.8 ms |    98.31 ms |        48.44 ms |            29.35 ms |         0.20 ms |             83.4% |
|    120 |      188.9 ms |   243.7 ms |    98.31 ms |        46.68 ms |            29.42 ms |         0.20 ms |             83.5% |

The scan accounts for about 83% of the timed server work per request. The higher p95 at offset 120 is noise: with 30 samples, p95 is the second-slowest request, and the server phase medians for that offset match the others. Median latency changes little with the offset because all three requests walk and enrich the full inventory before taking the page.

## Inventory refresh proposal

Start with an in-process snapshot of raw file inventory. Share one refresh across concurrent readers and publish the new snapshot only after a complete walk. Invalidate after successful single and batch deletes, TikTok downloads, uploads (including Add Media), and Vault moves or restores. Explicit rescans should refresh the inventory. Keep authorization and request-specific Vault visibility on the request path, and refresh current metadata for filters and sort order when those values change.

Use a bounded TTL to discover SMB/rsync changes and recover from missed invalidations. A watcher can shorten that window where recursive notifications are reliable, but should be advisory because events can be dropped and mounts vary. A root directory mtime check misses changes within child directories and in-place edits, so it cannot provide the only refresh trigger. Compare each option on nested directories and under concurrent mutations before choosing a TTL or watcher implementation.

A smaller first experiment would avoid the full `loadAll()` metadata read per list request or reuse one request-scoped Vault lookup during decoration. Those changes address part of the measured metadata or filtering costs while retaining immediate discovery through the full walk. `recordDiscoveredMedia` already skips the database write when provenance is unchanged. Re-run the same benchmark after any experiment and verify new files, deletes and Vault moves become visible within the expected window.

## Reusing parsed metadata and the Vault index (RC-54)

Measured on Heimdal on 2026-11-26 with the same setup as above (a fresh SQLite snapshot, read-only media mount, no network, CLIP/OCR backfill off, indexing idle, 9,760 files, Vault locked). The baseline is master `f2c8315`; the change mounts the RC-54 `lib/` over the same image. Variants ran interleaved in six pairs, each with 30 measured requests per offset. One baseline and one RC-54 run from the first batch, where the unchanged walk itself took about 2× longer (host contention), are excluded.

`media-meta` is a 6.3 MB JSON row (9,793 entries) that took ~21 ms to parse, and the Vault row is 1.7 MB (~6 ms), on every request. Both are now parsed once and reused until the database changes: `sqliteStore.changeToken()` combines SQLite's `PRAGMA data_version`, which changes when another connection commits, with a count of this process's own writes. The directory walk is unchanged, so files added or removed outside Rollcall still appear on the next request.

| Server phase median (offsets 0/60/120) |   Baseline |      RC-54 |
| -------------------------------------- | ---------: | ---------: |
| Walk                                   |  97–113 ms |  99–108 ms |
| Metadata                               |   45–61 ms |   19–23 ms |
| Route filter (incl. Vault decoration)  |   30–36 ms |   19–21 ms |
| Client median, final pair              | 193–206 ms | 155–160 ms |

That is about 38 ms (~22%) per request. The walk is now about two thirds of the server time, so an inventory cache (above) is the remaining lever; the cheaper wins are taken.

## Remembering unchanged folders (RC-134)

Measured on Heimdal on 2026-12-28 with 28,728 files in 51 folders: the routes from `createFaceRoutes()` in a throwaway container, with the previous night's database, a read-only media mount, no network and no Vault password set. Old and new code ran in turn three times, each with 8 measured requests per route after three warm-ups. The table shows the range of the three run averages, through receiving the response body.

By then the library had tripled and the walk was back to about two thirds of each request (324 ms of about 500 ms), nearly all of it one `stat` per file. `listMediaDir()` now remembers each folder's files and checks only the folder's own timestamps, which takes about 0.2 ms for all 51. Adding, removing or renaming a file changes its folder's timestamp, so those show up on the next request with no invalidation after deletes, uploads or downloads, which the inventory proposal above would have needed. Metadata and Vault state are still read for every request.

| Route                          |     Before |      After |
| ------------------------------ | ---------: | ---------: |
| `media-list?limit=60`          | 455–456 ms | 130–137 ms |
| `slideshow`                    | 488–497 ms | 141–151 ms |
| `tags`                         | 471–524 ms | 130–134 ms |
| `media-list` with search, sort | 528–561 ms | 192–209 ms |

Limits:

- A folder is remembered only once it and its files have been unchanged for 2 seconds, and for at most a minute. The minute covers files overwritten in place, which do not change their folder.
- A changed folder is read again in full. On Heimdal 26,816 of the files are in the top folder, so the first request after a download or import there still costs the full walk.
- Indexing, reconciliation, duplicate checks and the backfills still use `scanMediaDir()`, because they act on files that are missing.

What remains is about 70 ms merging metadata and about 50 ms looking up Vault membership per request.

## Reusing the finished list (RC-167)

Measured on Heimdal on 2026-12-28 with the same setup (28,778 files), RC-134 and RC-167 code in turn three times.

- `listMediaDir()` keeps its finished list, metadata included, and hands it out again while every folder is still remembered and `sqliteStore.changeToken()` has not moved. The files are frozen because calls share them. On the live server the database changed 3 times in 50 seconds, so most requests in a burst reuse the list.
- `vaultStore.relFromUrl()` skips decoding for paths with nothing to decode, which was 28,725 of 28,772 files. This helps every Vault lookup, not only lists.

Vault membership is still looked up, and whether the Vault is unlocked still checked, on every request.

| Route                          |     RC-134 |   RC-167 | RC-167, database changed before each request |
| ------------------------------ | ---------: | -------: | -------------------------------------------: |
| `media-list?limit=60`          | 128–139 ms | 31–46 ms |                                       236 ms |
| `slideshow`                    | 153–185 ms | 41–56 ms |                                       265 ms |
| `tags`                         | 137–171 ms | 31–38 ms |                                       369 ms |
| `media-list` with search, sort | 198–252 ms | 97–98 ms |                                       308 ms |

The last column is about what RC-134 takes in the same case (250, 267, 391 and 364 ms). About 100 ms of it is reading the metadata row again, which any database write causes.
