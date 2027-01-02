# User guide

Start with the [README](../README.md) for installation and sign-in. These workflows use the standalone UI. Backup and recovery instructions are in [operations](OPERATIONS.md).

## Hiding the page

Press the key left of **1** (`` ` ``), or **Hide** at the top of a page or **◼** in the viewer, to cover everything at once with a made-up terminal. The tab gets a neutral name and icon, all video and audio pauses, and every open Rollcall tab hides too. A reload stays hidden. The key types as usual in text fields and does nothing together with Ctrl, Cmd or Alt.

Only the **Return** button brings the page back, by click, **Enter** or **Space**, in all tabs. You are where you were, and videos and the Slideshow stay paused until you play them. The address bar and the browser's history still show Rollcall.

Hiding is not a lock: anyone can press Return. It does not keep the sign-in or the Vault open either. When one of them ran out meanwhile, Return leads to its prompt; when Rollcall cannot be reached to check, it says so instead of showing the page.

## Search

Open **Search** in the sidebar to look through the Library and the Vault together. Combine text, photos or videos, faces, tags, file size, video length and post date; every filter you add narrows the results. Sizes have one-click ranges such as **Below 10 MB** and **Above 100 MB**, and **Min** and **Max** take any size in MB. A file of exactly 10 MB counts as above 10 MB. Lengths work the same way, from **Under 15 s** to **Over 10 min**; type your own as `1:30`, or as a number of minutes. Photos have no length, so any length range leaves them out. The two date fields take any range, both days included, and replace a preset such as **Last 7 days**. Files without a post date are left out while a date range is set.

Sort by **largest first** to find what takes up the most space, or by length. **Select** works as in the Library, including delete and moving files in or out of the Vault. While the Vault is locked its files are left out; choose **In → Vault** to unlock it. The address bar holds the whole search, so bookmark it to keep it.

## Recently added

**Recently added** above the Library, Vault and Favorites lists files by when they reached Rollcall, not by when they were posted, so old posts you just downloaded come first. The dates, the months at the side and the day boxes then go by arrival too. The same order is in the sort list and in Search. For files from before Rollcall recorded arrivals, it is estimated from the file's date.

**↑** in the corner goes back to the top; after a jump to another month it loads the newest files again, unless you have files selected.

## Filtering by people

In the Library, Vault and Favorites, type a name under **Filters → Filter by person**, or click a face on a card. Add more people to see only the files that show all of them. Each person is a pill above the results: click it, or that person's face again, to take them out. The address holds everyone you picked, so a bookmark brings the same view back.

## Pictures on cards

Cards show the whole frame of a photo or video, so heads are no longer cut off. A video shows a moment near its start, or another one when that is dark or shows no face while the video has one. New files show a square crop at first; the full picture follows in the background.

## Choosing a layout

The Library, Vault and Favorites have four layouts, next to the grid sizes in the toolbar: **Portrait** (the default), **Square**, **Masonry** and **Contact sheet**. Masonry keeps the shape of each photo and video: a card goes to the column that is shortest so far, so read it roughly from left to right and top to bottom. A contact sheet shows as many files as possible, as small squares without names; hold the pointer over one to see whose it is. Its videos do not play under the pointer. The grid sizes work in every layout, and the layout is remembered together with them. Selecting a range with **Shift** or by dragging follows the order of the files, not their place on the page.

A person's page has masonry too: choose it in the first list above their files, where **Timeline** and **Grid** are. It is remembered apart from the Library's layout.

## Selecting many files

Choose **Select** in the Library, Vault, Favorites or Search, then click files, or hold **Shift** and click to select everything between the last file you clicked and this one. With a mouse you can also drag across the cards, and scroll with the wheel while you drag; a drag that starts on a selected file clears instead. With the keyboard, **Space** selects the focused file and **Shift+Space** everything up to it. In the Library, Vault and Favorites, the box next to a date selects or clears that whole day, including files further down that are not loaded yet; the current filters still apply. The bar at the top shows how many files are selected. Changing a filter or the sort clears the selection, and so does jumping to a month that is not loaded yet.

## Ready-made collections

**Albums → Ready-made collections** are filled by Rollcall itself, and are up to date each time you open the page. Each one opens in the album gallery with its filter set, where you can sort, add more filters or remove it. A collection without files is not shown.

- **Unwatched videos**: every video that was not played to near its end in the viewer, however short. Rollcall does not know what you watched before it began to keep track, so nearly all videos start here. To see only longer ones, open **Filters** and choose **Over 1 min** next to Length. A watched video leaves the list and stays watched when you start it again. What you play from a moment inside it, such as a scene, a text match or an album entry, does not count.
- **On this day**: files posted on today's day and month in earlier years, by your own clock. In years without a 29 February, files from that day show up on the 28th. Smart albums can use this date too.
- **Largest files**: above 10 MB, largest first.
- **Long videos**: 3 minutes or longer.

**Frequently appearing people** lists up to 12 people who are in the most visible files, with at least 5 each, and opens the album gallery with only their files.

Ready-made collections, frequently appearing people and hashtag albums include Vault files while unlocked. New smart albums default to **All visible media**. Choose **Library** or **Vault** to limit them to one location. The filters for length and unwatched videos work in the Library, the Vault and your albums, but cannot be saved in a smart album.

## Albums of your own

Select files in the Library, Vault, Favorites or Search and choose **Add to album**, then pick an album or name a new one. Everything you selected goes in, also files further down that are not loaded. A file is in an album only once: adding it again changes nothing, and the message says how many were already in it or could not be found.

**Albums → Your albums** lists them. An album opens like the Library, with the same filters, sorting, layouts and selection. There you can rename or delete it, and **Take out of album** removes the selected files from it. Neither deletes the files themselves.

Files that are deleted disappear from their albums, and are back in them when they are restored from the Vault trash or downloaded again under the same name. Moving a file in or out of the Vault does not change its albums. While the Vault is locked, an album shows and counts only its Library files and does not say that there are others. Albums can then be renamed but not deleted, whatever is in them, so that none disappears with files you cannot see. Names of albums are always shown. An album does not protect files: old recordings that Rollcall removes by itself go all the same, unless they are favourites.

## New-media Inbox

The Inbox shows media with a known arrival time. Older media without arrival provenance stays in Library or Vault until a later import records it. Opening an Inbox item does not mark it reviewed; use the card action or **Mark displayed items reviewed**. The Inbox has separate Library and Vault scopes. Vault items require an unlocked Vault and are excluded from the public sidebar badge; while it is locked, the Inbox asks for the Vault password and then shows the same scope and filter. Review state persists in the media metadata store.

## Quality review

Quality review has a separate reviewed gate for unnamed person clusters. Marking one reviewed removes it from the Review queue, but it remains in Unknown and can be restored with the Review filter. The decision follows the matched person through rescans. A newly formed cluster remains unreviewed. The Review page also supports selecting displayed clusters for bulk merge into one person or bulk deletion; these actions run one person at a time and stop on the first error, reporting how many completed. Manual merges pin the faces of both people to the retained person, including people without source handles. If assignments change while clustering is running, the scan retries clustering against the latest saved assignments without repeating detection. This protects future merges; it cannot infer the intended targets of merges already lost before this fix.

Rollcall can be set to keep only the best faces of each person. The number of detected faces then still counts all of them, and **Review faces** shows the ones that were kept. Files and who they belong to do not change. Someone without any face, such as a person added by hand, is shown as an alien.

The People and person pages show how many of a person's faces **look alike**: the share of up to 150 of their clearest faces that belong to the largest group of matching ones. It is not a check of who someone is, and it is missing for people with one face.

**Mixed groups** on the Review page lists people whose faces do not all look alike, the most doubtful first. Each entry shows the largest group of faces that look alike, an example of every other look, how many faces are outside the largest group, and how many of those are unclear pictures (small, turned away or barely detected) that may still be the same person. Rollcall compares up to 150 of a person's clearest faces and leaves out groups with too few different faces to be sure, such as one stranger among many. Accounts are listed too, because an account collects every face in its own posts. The list changes nothing by itself: open the person to split them, or to move or reject single faces, or mark the group reviewed. That is the same mark as in the Unknown people queue, and it stays when new faces arrive. While the Vault is locked, faces from its files are neither compared nor counted.

**Review faces** on a person page starts with **Possible other people**: groups of at least two faces that look like each other but not like the person's largest group. Each shows all of its faces, how far it is from the largest group, and whether it looks like someone else or may be the same person at another angle. Click a face to leave it out, then move the group to a new person, with or without a name, or to someone already in Rollcall. Nothing moves until you confirm it, moved faces stay put on later scans, and a new person is marked **Keep separate** from the one they came from. An account keeps all of its own posts, also those where only the moved faces were found. **View** opens the files of a group, and **Delete** removes them after asking, with everyone who is in them: files in the Vault go to its trash, all others are gone for good, and posts are not downloaded again. Both count files, as several faces can share one. A face you left out keeps its file only when no other face of the group is in it. When Rollcall keeps only the best faces of each person, a group can have more files than it shows. **They belong here** hides a group from these suggestions and from Mixed groups, including new faces with the same look, until you choose **Check them again**. While the Vault is locked, faces from its files are neither shown, moved nor deleted.

Scans keep manual corrections: moved and split faces, faces you said belong, merges, rejected faces, chosen covers, names and pairs marked **Keep separate**. A new face that looks like two people you named, or two you kept separate, does not join them. After a merge, whoever was kept separate from either person stays separate from the merged one. Corrections also return when a file was missing during a scan or is restored from the Vault trash, as long as it has the same name. They are lost when a file is renamed outside Rollcall, and when a person's last file goes missing, because the person then leaves the index.

Library, Vault, Search and Favorites can sort by largest or smallest first and filter by size: with one click, or with your own smallest and largest size in MB. Smart albums keep a size and this sorting too, and hashtag albums open in the album gallery, where both work. On the Albums page, **Largest in total** sorts smart and hashtag albums by what all their files take up together, and shows it. While you sort or filter by size, each file shows its size and the Library does not group by date.

**Likely outdoors** on the Search page shows files whose picture looks like a beach, pool, garden, street or nature. It is a suggestion, and it is careful: in a test on 180 pictures from different accounts, 79 of the 80 it called outdoors were outdoors, but it finds only about a third of all outdoor files. A file that is not shown may still be outdoors. Videos are judged by their thumbnail alone. It combines with the other filters and with smart search, and on its own it works while the faces sidecar is off. Files whose picture Rollcall has not analysed are left out; the page says how many.

A person's files can be sorted by **Largest first** or **Smallest first** and filtered by size, with the same one-click choices as Search, together with the type and tag filters. With **Group by post** on, a post counts with the total size of its files that are shown. While you sort or filter by size, each file shows its size. Files whose size cannot be read go last, and a size filter leaves them out.

**In the same photos and videos** on a person page lists who else has a face in this person's files, most files first. The number opens those files. It only says that both were found in them, not how people know each other. A file counts once however many frames show both, and files added by hand do not count, because they do not say whose face is where. An account collects every face in its own posts, so friends show up here once their faces are split off. While the Vault is locked, its files and the people found only there are left out.

Rejecting a face removes that detection for good and does not teach Rollcall who it is not. When the face belongs to someone else, use **Move to…** instead, so it goes to the right person.

Deleting a person leaves the source media in place, so a later rescan can recreate its cluster. Use **Mark reviewed** when the intent is to clear the review queue without changing face data.

## Profile recovery

Open **Review queues → Profile recovery** to inspect favorites syncs that reported a missing account, including accounts automatically unfavorited after two qualifying misses. Rate limits and transport errors are recorded on the row but do not add it to the queue. A run with three or more missing accounts ignores those misses. A missing identity or transport error does not prove that an account was deleted. The queue excludes Vault people and Vault-only profiles and counts only retained Library files. Sync history starts with the first favorites job after installation.

**Recheck** looks up the current profile without downloading posts or adding a miss. If monitoring is off, use **Restore monitoring** after a successful check. For a renamed account, enter the replacement handle, preview the public details and confirm only if you recognize the person. Confirmation checks the account again and rejects handles owned by someone else. The old handle remains an alias and existing file attribution stays intact. Relinking leaves monitoring on or off as it was, and moves a scheduled profile monitor from the old handle to the new one. The preview warns when the replacement is a different TikTok account from the one recorded by the last successful favorites sync, Recheck or relink. While TikTok is rate limiting downloads, Recheck, preview and relink wait until the limit clears; Dismiss and Restore still work. **Dismiss** removes a row from the queue and keeps its evidence; it returns only after a later missing-account failure.

## Incremental duplicate scans

Duplicate scans reuse SHA-256 hashes when a file's size, modification time, and change time match the saved signature. Only new or changed content is read, and new hashes are compared against the entire current library. Exact matching does not decode images or extract video frames.

Hashes are checkpointed after 25 attempted files or two seconds of hashing, whichever comes first, and at completion. Restarting an interrupted scan reuses checkpointed hashes. A single file must finish hashing before a checkpoint; up to the current batch can require reprocessing after an interruption. Deleted files are removed from the cache. Files that change during hashing are reported as failed and retried on a later scan.

Progress distinguishes cached, newly hashed, and failed files. Results show recoverable bytes assuming one copy is kept per exact duplicate group, and the selection bar shows the bytes selected for deletion. Legacy caches are upgraded once to add size and change-time signatures; older completed reports are invalidated and replaced by a new scan. Scans remain user-triggered.

## Downloads

Open **Manage → Downloads** to see profile and favorites batches, live transfer speed, the last successful sync and consecutive failed syncs per profile. Filter by profile, run or current outcome. Expand an attempt to see timestamps and previous failures. **Recent runs** in Add media still shows the most recent 20 completed runs.

After a restart, unfinished work is marked **interrupted**. Use **Retry** for one failed or interrupted item, or select a run and choose **Retry all failures in run**. The batch action includes every affected profile even if another filter is active. A failed listing is fetched again. Known posts are retried directly with the original quality and batch ID, skipping saved and deliberately deleted posts. Only one profile, favorites or retry request can run at a time.

The standalone server stores history in Rollcall’s SQLite database. When a Vault password is configured, unlock the Vault on either tab to view history, manage backfills and retry downloads because one batch can include private profiles.

## Import provenance

New uploads and downloads record arrival time separately from the original media creation date, plus import method and a shared batch ID. Downloads retain the source URL/account; uploads retain the original filename. Profile and favorites runs include the batch ID in their history. Metadata refreshes and repeat import hooks preserve the original import event.

The first complete filesystem scan establishes a baseline with unknown arrival dates for legacy media. Later filesystem additions record first discovery time, which is explicitly labeled in media details and is not a claim about when the file was copied. Partial or unreadable directory scans do not establish a baseline. Import details appear in the lightbox metadata panel on both pages. The media-meta discovery-state key persists baseline initialization in SQLite.

## Vault

Open a person and choose **More actions → Add person and media to Vault**. Vault lists that person under **People in Vault**. Their indexed media and downloads from their known handles go to the Vault, including media linked to them by later scans.

Use **Select → Add to Vault** in the Library or a person's gallery, and **Select → Move to Library** in the Vault or a person's gallery. **Move person to People** returns the profile to People and its files to the Library. Files added separately or shared with another vaulted person stay in the Vault. Moving a specific file to the Library works even if its person stays in the Vault.

Deleting a Vault file moves it to the trash; deleting a Library file is permanent. **Trash** at the top of the Vault lists deleted files with a picture, their size, when they were deleted and until when they are kept (7 days unless `ROLLCALL_VAULT_TRASH_DAYS` says otherwise). After that, Rollcall deletes them for good within about a day if `ROLLCALL_VAULT_TRASH_CLEANUP` is on; otherwise they stay until you or a cleanup job deletes them. The trash page says which applies. With `ROLLCALL_VAULT_TRASH_PHOTOS` on, Rollcall looks through each deleted video on its last day in the trash and saves its best photos, 6 at most, to the Vault under the same account. Pictures the Library or the Vault already has are left out. The photos wait in the Inbox like an upload, and the video is not deleted automatically before this is done. Restoring a video stops it, and deleting one by hand saves no photos. Recordings from Hentai-Park can go to the trash by themselves, when they take up too much space or when nobody made them a favourite in time ([operations](OPERATIONS.md#old-hentai-park-recordings)). With copies to Telegram on, the trash page says whether each of them was copied, and none is deleted automatically before that. Restore or permanently delete one file, select several, or use **Empty trash** to delete everything listed for good; a file that could not be restored stays and says why. Restored files return under the same name and are scanned again. While the Vault is locked nothing about the trash shows, not even its count.

Rollcall can also remove old recordings from Hentai-Park by itself when they fill the Vault, if that is switched on (`ROLLCALL_VAULT_RECORDINGS_START_GB`). It moves the oldest to the trash, where they say **Removed by Rollcall to free up space** and are kept for 1 day instead of 7, and it saves their photos first unless Hentai-Park already sent some. Only favourites are safe from this, so make a recording a favourite to keep it; being in an album is not enough. A recording you restore is left alone for 30 days.

To name someone face detection did not find, open the file in the Vault, choose **ⓘ** and use **Add a person**. A new name creates a person; an existing name adds the file to that person. This works for one Vault file at a time. The person is kept through later scans without needing a detected face, and is hidden while the Vault is locked if all their files are in it. If a later scan finds exactly one new, unknown person in that file, their faces join the person you made; otherwise merge them yourself. **Remove … from this file** undoes it, and removes a person who has no other files or faces. Deleting the file also removes the link, and restoring the file does not bring it back.

## Photo sets

Open a video and choose **▦ Make photo set**. Rollcall looks through the video for sharp, varied shots of the people in it, including back views and covered faces, and shows them with everything ticked. Untick the ones you don't want and choose **Save**. Nothing is saved before that. You can close the panel while it works and start sets for other videos: they are made one at a time, in the order you started them, and each waits for your review. The sidebar has a row for every set on every page, with the video's thumbnail and the progress, then how many photos wait for review; choose it to go back to the video and its photos. If the run failed, choosing it shows why, and nothing starts again until you choose **Try again**. The **×** on a row takes a queued set out of the queue, or clears one that failed or found nothing. The video's card in the Library, Favorites and the person's gallery has the same note. For a Vault video, both are hidden while the Vault is locked.

Up to 10 sets are held at once, counting the ones you have not saved or discarded yet. They are only in the server's memory, so a restart loses them, including the queue.

Saved photos are ordinary media files next to the video, with the video's date and account, so they appear under the same person once they are scanned, whether or not a face is visible. An account that has no person yet gets one. To take a Vault photo off a person it shows no face of, open it, choose **ⓘ** and use **Remove … from this file**. Photos from a Vault video go to the Vault. If the video has no known account, photos without a visible face are not linked to anyone.

A short clip gives about one photo per two seconds, and any video at most 20. Up to 120 moments are checked, so a long recording can have good moments that are missed. Closed eyes are not detected.

Hentai-Park can also send its recordings here for photos. Rollcall keeps only the photos, puts them in the Vault under the recording's account, and lists them in the Vault Inbox because nobody has reviewed them. These wait until your own sets are made.

## Going on with a video

The viewer remembers where you left a video of a minute or longer and goes on from there the next time, in any browser. It says so for a moment, with **Start over** next to it. A video you left in its first 10 seconds or near its end starts from the beginning. Opening a video at a moment, such as a scene, a text match or an album entry, still starts there and does not change where you left the whole video, and neither do previews in the gallery. Deleting a video forgets its place, and videos in a locked Vault keep theirs to themselves.

## Send to Telegram

When the server has Telegram configured, **Maintenance → Telegram** signs in with your phone number, the code Telegram sends (usually a message from “Telegram” in your Telegram app, not an SMS; the form says where it went) and, if set, your two-step verification password. If the code never arrives, choose **Sign in with a QR code instead** and scan it in Telegram on your phone under Settings → Devices → Link Desktop Device. Then use **✈** in the media viewer, or **Select → Send to Telegram** in the Library, to send files to your Saved Messages. Photos and videos arrive as albums of up to 10 with the person, handle and source as captions; files stay in Rollcall. Files already sent are not sent again. Unlock the Vault first if it is locked. **Recent sends** on the Maintenance panel shows progress and failures.

To send a person's new downloads automatically, open the person and turn on **✈ Auto-send**. Only downloads that arrive from then on are sent (if anyone is in the Vault, only after face indexing has looked at them), matched by their TikTok handle; files already in Rollcall, uploads without a handle, and anything in the Vault are not. People in the Vault cannot use auto-send.

While auto-send is on and Telegram is connected, **More actions → Send auto-sent downloads to** picks where that person's downloads go: Saved Messages, or any person, group or channel the Telegram account can post to. **Default** uses the server's configured chat. The list is read from Telegram when you open More actions; the server reuses it for 5 minutes, so a chat you just joined can take that long to appear. Switching auto-send off forgets the chat.
