<script>
	import { onMount } from 'svelte';
	import PortraitRefresh from './PortraitRefresh.svelte';
	import IntegrityChecks from './IntegrityChecks.svelte';
	import SimilarGroup from './SimilarGroup.svelte';
	import TelegramAccount from './TelegramAccount.svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { requestJson } from '#lib/rollcall-api.js';

	/** @typedef {{title: string, detail: string, error?: boolean, items?: string[]}} Job */
	/** @typedef {Omit<Job, 'title'>} JobStatus */
	/**
	 * Fields read from the status endpoints; each describer uses its own subset.
	 * @typedef {{error?: string | null, running?: boolean, phase?: string, done?: number, total?: number, clusterRetries?: number, state?: string, failed?: number | null, remaining?: number | null, setAside?: number | null, partial?: boolean, lastSuccessAt?: string | null, runs?: {ok?: boolean, error?: string, trigger?: string, downloaded?: number, skipped?: number}[]}} JobData
	 */
	/** @typedef {{createdAt: string | number, type: string, sourceName?: string, sourceId?: string, targetName?: string, targetId?: string, faceCount?: number, missingCount?: number, backup?: string}} Operation */
	/**
	 * @typedef {object} ReconcileReport
	 * @property {number} diskCount
	 * @property {number} indexedCount
	 * @property {string[]} missing
	 * @property {string[]} unindexed
	 * @property {string[]} staleMetadata
	 * @property {{id: string, name?: string, removed?: boolean}[]} [affectedPeople]
	 * @property {string | null} [blockedReason]
	 * @property {boolean} [largeRepair]
	 * @property {string} [previewDigest]
	 * @property {{folder: string, count: number}[]} [removedFolders]
	 * @property {boolean} [includeRemovedFolders]
	 */
	/** @typedef {import('./SimilarGroup.svelte').ShotGroup} ShotGroup */
	/** @typedef {{state: string, phase?: string, done?: number, total?: number, reused?: number, failed?: number, completedAt?: string | number, error?: string, offset: number, groups: ShotGroup[], groupCount: number}} SimilarState */
	let refreshing = $state(false), history = $state(/** @type {Operation[]} */ ([])), historyMessage = $state('');
	let report = $state(/** @type {ReconcileReport | null} */ (null)), reconcileMessage = $state(''), inspecting = $state(false), indexing = $state(false);
	let similar = $state(/** @type {SimilarState | null} */ (null)), groups = $state(/** @type {ShotGroup[]} */ ([])), similarMessage = $state(''), threshold = $state('6');
	let scanBusy = $state(false), cancelBusy = $state(false), moreBusy = $state(false), offset = $state(0);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;
	let reconcileRevision = 0, similarRevision = 0, historyRevision = 0, jobsRevision = 0, alive = true;
	const lockedMessage = 'Locked: results can include Vault items. Unlock the Vault to see them.';
	/** @param {unknown} err */
	const errorText = (err) => /unlock vault/i.test(/** @type {Error} */ (err).message) ? lockedMessage : /** @type {Error} */ (err).message;
	/** @param {string} url @param {unknown} [body] */
	const post = (url, body) => requestJson(url, { method: 'POST', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
	/** @param {JobData} data @returns {JobStatus} */
	function describeIndex(data) { return data.error ? { detail: `Failed: ${data.error}`, error: true } : { detail: data.running ? `${data.phase}: ${data.done}/${data.total}${data.clusterRetries ? ` · ${data.clusterRetries} clustering retries` : ''}` : 'Idle' }; }
	const ocrTitle = 'OCR backfill';
	const ocrLockedDetail = 'Unlock Vault to see OCR status';
	const ocrStates = { disabled: 'Disabled', waiting: 'Waiting for first run', running: 'Running', pending: 'Waiting for next run', 'up-to-date': 'Up to date', attention: 'Needs attention' };
	/** @param {JobData} data @returns {JobStatus} */
	function describeOcr(data) {
		const state = /** @type {keyof typeof ocrStates} */ (data.state);
		const details = [ocrStates[state] ?? 'Status unavailable'];
		if (data.partial) details.push('Partial media scan');
		if (data.remaining != null) {
			const counts = `${data.remaining} queued, ${data.setAside} set aside, ${data.failed} failed`;
			details.push(state === 'running' ? `Previous pass: ${counts}` : counts);
		}
		if (data.error) details.push(data.error);
		if (data.lastSuccessAt) details.push(`Last successful run ${new Date(data.lastSuccessAt).toLocaleString()}`);
		return { detail: details.join(' · '), error: state === 'attention' };
	}
	/** @param {JobData} data @returns {JobStatus} */
	function describeDuplicates(data) { return data.state === 'failed' ? { detail: `Scan failed${data.error ? `: ${data.error}` : ''}`, error: true } : { detail: data.state === 'running' ? 'Scan in progress' : data.state === 'complete' ? 'Last scan complete' : 'No scan running' }; }
	/** @param {JobData} data @returns {JobStatus} */
	function describeDownload(data) { return data.error ? { detail: `Failed: ${data.error}`, error: true } : { detail: data.running ? `${data.phase || 'Downloading'}: ${data.done || 0}/${data.total || 0}${data.failed ? `, ${data.failed} failed` : ''}` : 'Idle' }; }
	/** @param {JobData} data @returns {JobStatus} */
	function describeHistory(data) {
		const latest = data.runs?.[0]; if (!latest) return { detail: 'No recorded runs yet' };
		const errors = latest.ok === false && latest.error ? latest.error.split('; ') : [];
		const summary = `${latest.trigger}: ${latest.downloaded} downloaded, ${latest.skipped} skipped`;
		return { detail: errors.length > 1 ? `${summary}, ${errors.length} errors` : `${summary}${errors.length ? ` (${errors[0]})` : ''}`, error: latest.ok === false, items: errors.length > 1 ? errors : [] };
	}
	/** @type {[string, string, (data: JobData) => JobStatus][]} */
	const definitions = [['Face indexing', '/api/media/index-status', describeIndex], [ocrTitle, '/api/media/ocr-status', describeOcr], ['Duplicate scan', '/api/media/duplicates/status', describeDuplicates], ['Profile and favorites download', '/tiktok/download-profile/status', describeDownload], ['Latest scheduled/manual download', '/tiktok/download-history', describeHistory]];
	// Every job has its row from the start, so the tools below do not move when the answers arrive.
	let jobs = $state(/** @type {Job[]} */ (definitions.map(([title]) => ({ title, detail: 'Checking…' }))));
	async function loadJobs() {
		const revision = ++jobsRevision; refreshing = true;
		const results = await Promise.allSettled(definitions.map(([, url]) => /** @type {Promise<JobData>} */ (requestJson(url))));
		if (!alive || revision !== jobsRevision) return;
		jobs = results.map((result, i) => ({ title: definitions[i][0], ...(result.status === 'fulfilled' ? definitions[i][2](result.value) : /unlock vault/i.test(/** @type {Error} */ (result.reason).message) ? { detail: definitions[i][0] === ocrTitle ? ocrLockedDetail : 'Unlock Vault to see download history' } : { detail: `Status unavailable: ${/** @type {Error} */ (result.reason).message}`, error: true }) })); refreshing = false;
	}
	async function loadHistory() {
		const revision = ++historyRevision;
		try { /** @type {{operations?: Operation[]}} */ const data = await requestJson('/api/media/operation-history'); if (alive && revision === historyRevision) { history = data.operations || []; historyMessage = history.length ? '' : 'No recorded operations yet.'; } }
		catch (err) { if (alive && revision === historyRevision) { history = []; historyMessage = /unlock vault/i.test(/** @type {Error} */ (err).message) ? errorText(err) : `History unavailable: ${/** @type {Error} */ (err).message}`; } }
	}
	function refreshAll() { void loadJobs(); void loadHistory(); void loadSimilar(); }
	/** @param {boolean} [repair] @param {boolean} [includeRemovedFolders] Preview references in folders with no media; the repair uses the confirmed preview's choice. */
	async function inspect(repair = false, includeRemovedFolders = false) {
		if (inspecting) return;
		if (repair && (!report || !report.missing.length || report.blockedReason || !window.confirm('Remove index references to files currently missing from disk? People with no remaining faces may be removed. Media files and metadata will be preserved.'))) return;
		let confirmLargeRepair = false;
		// The early return above guarantees a report when repairing.
		if (repair && /** @type {ReconcileReport} */ (report).largeRepair) { confirmLargeRepair = window.confirm('This removes references to at least 25% of tracked media. Verify the mount and affected people before proceeding. A database backup will be saved.'); if (!confirmLargeRepair) return; }
		const revision = reconcileRevision;
		const digest = report?.previewDigest, included = report?.includeRemovedFolders === true; inspecting = true; reconcileMessage = ''; report = null;
		try {
			if (repair) {
				await post('/api/media/reconciliation/repair', { previewDigest: digest, confirmLargeRepair, ...(included ? { includeRemovedFolders: true } : {}) });
				if (!alive || revision !== reconcileRevision) return;
			}
			/** @type {ReconcileReport} */
			const data = await requestJson(`/api/media/reconciliation${includeRemovedFolders ? '?includeRemovedFolders=true' : ''}`);
			if (alive && revision === reconcileRevision) report = data;
		} catch (err) {
			if (alive && revision === reconcileRevision) reconcileMessage = /** @type {Error} */ (err).message;
		} finally {
			if (alive) inspecting = false;
		}
	}
	function includeRemovedFolders() {
		const count = (report?.removedFolders || []).reduce((total, folder) => total + folder.count, 0);
		if (window.confirm(`Include ${count} index references in folders that contain no media? Only continue if these folders were removed on purpose, not storage that is unmounted. Media files are not changed.`)) void inspect(false, true);
	}
	async function indexUnindexed() {
		if (indexing || inspecting || !report?.unindexed?.length) return;
		const revision = reconcileRevision;
		indexing = true; report = null;
		try {
			/** @type {{total: number}} */
			const result = await post('/api/media/reconciliation/index-unindexed');
			if (!alive || revision !== reconcileRevision) return;
			reconcileMessage = `Queued ${result.total} unindexed files. Inspect again after face indexing finishes.`;
			refreshAll();
		} catch (err) {
			if (alive && revision === reconcileRevision) reconcileMessage = /** @type {Error} */ (err).message;
		} finally {
			if (alive) indexing = false;
		}
	}
	async function loadSimilar(append = false) {
		const revision = ++similarRevision; clearTimeout(timer); moreBusy = true;
		try {
			/** @type {SimilarState} */
			const data = await requestJson(`/api/media/similar-shots?offset=${append ? offset : 0}&limit=20`);
			if (!alive || revision !== similarRevision) return;
			similar = data;
			similarMessage = data.state === 'failed' ? /** @type {string} */ (data.error) : `${data.state}${data.phase ? ` (${data.phase})` : ''}: ${data.done || 0}/${data.total || 0} · ${data.reused || 0} cached · ${data.failed || 0} unreadable${data.completedAt ? ` · ${new Date(data.completedAt).toLocaleString()}` : ''}`;
			if (data.state === 'complete') { groups = append ? [...groups, ...data.groups] : data.groups; offset = data.offset + data.groups.length; }
			else { groups = []; if (data.state === 'running') timer = setTimeout(() => void loadSimilar(), 1500); }
		} catch (err) { if (alive && revision === similarRevision) { similar = null; groups = []; similarMessage = errorText(err); } }
		finally { if (alive && revision === similarRevision) moreBusy = false; }
	}
	async function startScan() { if (scanBusy) return; scanBusy = true; groups = []; try { await post('/api/media/similar-shots/scan', { threshold: Number(threshold) }); await loadSimilar(); } catch (err) { similarMessage = /** @type {Error} */ (err).message; } finally { scanBusy = false; } }
	async function cancelScan() { if (cancelBusy) return; cancelBusy = true; try { await post('/api/media/similar-shots/cancel'); await loadSimilar(); } catch (err) { similarMessage = /** @type {Error} */ (err).message; } finally { cancelBusy = false; } }
	/** @param {ShotGroup} group @param {number} index */
	function openGroup(group, index) { openViewer(group.files, index); }
	onMount(() => {
		// Reload jobs rather than cancelling them: a lock during the first load would otherwise leave the list empty.
		const locked = () => {
			// Invalidate Vault-inclusive responses without allowing overlapping repairs.
			reconcileRevision++; report = null; reconcileMessage = '';
			similarRevision++; historyRevision++; clearTimeout(timer); groups = []; similar = null; history = [];
			jobs = jobs.map((job) => job.title === ocrTitle ? { title: ocrTitle, detail: ocrLockedDetail } : job.title.includes('download') ? { title: job.title, detail: 'Locked' } : job);
			similarMessage = lockedMessage; historyMessage = lockedMessage; void loadJobs();
		};
		window.addEventListener('rollcall-vault-locked', locked); window.addEventListener('rollcall-media-changed', refreshAll); refreshAll();
		return () => { alive = false; jobsRevision++; similarRevision++; historyRevision++; clearTimeout(timer); window.removeEventListener('rollcall-vault-locked', locked); window.removeEventListener('rollcall-media-changed', refreshAll); };
	});
</script>

<svelte:head><title>Maintenance · Rollcall</title></svelte:head>
{#snippet fileList(/** @type {string} */ label, /** @type {string[]} */ urls)}
	<details>
		<summary>{label}: {urls.length}</summary>
		{#each urls.slice(0, 100) as url}<p>{url}</p>{/each}
		{#if urls.length > 100}Showing the first 100 entries.{/if}
	</details>
{/snippet}

<main>
	<header class="workspace-heading maintenance-heading">
		<p>See what Rollcall is doing and what failed, then inspect or repair the library.</p>
		<div class="maintenance-header-actions">
			<button id="maintenance-refresh-btn" disabled={refreshing} onclick={refreshAll}>Refresh status</button>
		</div>
	</header>
	<div class="maintenance-sections">
		<section id="maintenance-jobs" class="duplicate-suggestions" aria-labelledby="maintenance-jobs-title" aria-live="polite">
			<h2 id="maintenance-jobs-title">Jobs</h2>
			{#each jobs as job}<div class="duplicate-suggestion-row"><strong>{job.title}</strong><span class:maintenance-error={job.error}>{job.detail}</span>{#if job.items?.length}<details class="maintenance-error-list"><summary>Show errors</summary><ul>{#each job.items as item}<li>{item}</li>{/each}</ul></details>{/if}</div>{/each}
		</section>
		<IntegrityChecks preview={() => inspect()} disabled={inspecting || indexing} />
		<PortraitRefresh />
		<TelegramAccount />
		<section class="maintenance-tools">
			<h2>Library reconciliation</h2>
			<p>Compare files on disk with indexed records. Inspection makes no changes.</p>
			<button id="reconcile-inspect" disabled={inspecting || indexing} onclick={() => inspect()}>Inspect library</button>
			<div id="reconcile-report" aria-live="polite">
				{#if reconcileMessage}<p>{reconcileMessage}</p>{/if}
				{#if report}
					<p>{report.diskCount} files on disk · {report.indexedCount} indexed records</p>
					{#if report.missing.length}
						<div class="finding" role="group" aria-label="Missing files">
							<div>
								{@render fileList('Missing files', report.missing)}
								<p>Repair removes missing references and preserves media files and import metadata.</p>
								<details>
									<summary>Affected people: {(report.affectedPeople || []).length}</summary>
									{#each report.affectedPeople || [] as person}
										<p>{person.name || person.id}: {person.removed ? 'person will be removed' : 'missing media references will be removed'}</p>
									{/each}
								</details>
							</div>
							{#if !report.blockedReason}
								<button id="reconcile-repair" disabled={inspecting || indexing} onclick={() => inspect(true)}>Repair missing references</button>
							{/if}
						</div>
					{/if}
					{#if report.removedFolders?.length}
						<div class="finding" role="group" aria-label="Folders with no media">
							<div>
								<details>
									<summary>Folders with no media: {report.removedFolders.length}</summary>
									{#each report.removedFolders.slice(0, 100) as removed}<p>{removed.folder}: {removed.count} index references</p>{/each}
									{#if report.removedFolders.length > 100}Showing the first 100 entries.{/if}
								</details>
								<p>{report.includeRemovedFolders ? 'Missing files include references in these folders.' : 'Repair skips references in these folders. Include them only if the folders were removed on purpose.'}</p>
							</div>
							{#if !report.includeRemovedFolders && !report.blockedReason}
								<button id="reconcile-include-removed" disabled={inspecting || indexing} onclick={includeRemovedFolders}>Include removed folders</button>
							{/if}
						</div>
					{/if}
					{#if report.blockedReason}<p class="maintenance-error">{report.blockedReason}</p>{/if}
					{#if report.unindexed.length}
						<div class="finding" role="group" aria-label="Unindexed files">
							{@render fileList('Unindexed files', report.unindexed)}
							<button id="reconcile-index" disabled={inspecting || indexing} onclick={indexUnindexed}>Index unindexed files</button>
						</div>
					{/if}
					{#if report.staleMetadata.length}
						<div class="finding">{@render fileList('Metadata without a file (retained)', report.staleMetadata)}</div>
					{:else if !report.missing.length && !report.unindexed.length && !report.removedFolders?.length && !report.blockedReason}
						<p>No discrepancies found.</p>
					{/if}
				{/if}
			</div>
		</section>
		<details class="maintenance-tools">
			<summary><h2>Recent operations</h2></summary>
			<p>Recent merges and repairs are saved across restarts. Merge snapshots are retained for recovery; Undo controls are not available yet.</p><div id="operation-history" aria-live="polite">{historyMessage}{#each history as operation}<p>{new Date(operation.createdAt).toLocaleString()}: {#if operation.type === 'person_merge'}{operation.sourceName || operation.sourceId} → {operation.targetName || operation.targetId} ({operation.faceCount} faces){:else}repaired {operation.missingCount} missing references. Backup: {operation.backup}{/if}</p>{/each}</div>
		</details>
		<details class="maintenance-tools">
			<summary><h2>Similar shots</h2></summary>
			<p>Visual suggestions for manual comparison. Cropped, mirrored and edited copies are suggested once files are indexed for smart search. Videos use one representative frame. These are not exact duplicates. For photos taken in a row, Rollcall can suggest which one to keep; a suggestion or your own choice only marks the photo and deletes nothing.</p><label for="similar-threshold">Similarity tolerance</label> <select id="similar-threshold" bind:value={threshold}><option value="3">Strict</option><option value="6">Balanced</option><option value="10">Loose</option></select> <button id="similar-scan" disabled={scanBusy || similar?.state === 'running'} onclick={startScan}>Scan similar shots</button> {#if similar?.state === 'running'}<button id="similar-cancel" disabled={cancelBusy} onclick={cancelScan}>Cancel scan</button>{/if}<p id="similar-status" role="status">{similarMessage}</p><div id="similar-groups">{#if similar?.state === 'complete' && !groups.length}No similar shots found at this tolerance.{/if}{#each groups as group (group)}<SimilarGroup {group} onopen={(index) => openGroup(group, index)} />{/each}</div>{#if similar?.state === 'complete' && offset < similar.groupCount}<button id="similar-load-more" disabled={moreBusy} onclick={() => loadSimilar(true)}>Load more groups</button>{/if}
		</details>
		<details class="maintenance-tools">
			<summary><h2>Advanced</h2></summary>
			<h3>Suggested external schedule</h3>
			<p>Run favorites every 6 hours and refresh metadata daily. Rollcall does not schedule these jobs internally, avoiding duplicate work when multiple instances run. When <code>INDEXER_AUTH_TOKEN</code> is set, include an <code>X-Indexer-Token</code> header on each call.</p>
			<p><code>POST /tiktok/download-favorites</code><br /><code>POST /tiktok/refresh-meta</code></p>
			<a class="maintenance-dashboard-link" href="https://tikwmapi.com/dashboard" target="_blank" rel="noopener noreferrer">TikwmAPI dashboard</a>
		</details>
	</div>
</main>

<style>
	.maintenance-heading {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
	}

	.finding {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 12px;
		padding: 12px 0;
		border-top: 1px solid #333;
	}

	.finding summary { cursor: pointer; }
	.maintenance-tools > summary { cursor: pointer; }
	.maintenance-tools > summary h2 { display: inline; }
	.maintenance-tools > h3 { margin-top: 16px; }
</style>
