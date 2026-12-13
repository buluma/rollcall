<script>
	import { onMount } from 'svelte';
	import { requestJson } from '#lib/rollcall-api.js';
	import { formatClock } from '#lib/moment-albums.js';
	import { videoPreviews } from '#lib/video-previews.js';

	/** @typedef {{personId: string, frameSec: number, cropUrl?: string}} Sample */
	/** @type {{url: string, getVideo: () => HTMLVideoElement, capture: () => void}} */
	let { url, getVideo, capture } = $props();
	let duration = $state(0);
	let time = $state(0);
	let target = $state(/** @type {number | null} */ (null));
	let frame = $state('');
	let samples = $state(/** @type {Sample[]} */ ([]));
	let names = $state(/** @type {Record<string, string>} */ ({}));
	let selected = $state('');
	const visible = $derived(samples.filter(s => s.frameSec < duration));
	const matches = $derived(visible.filter(s => s.personId === selected));
	const previous = $derived(matches.findLast(s => s.frameSec < time - 0.001));
	const next = $derived(matches.find(s => s.frameSec > time + 0.001));
	/** @type {ReturnType<typeof videoPreviews>} */
	let previews;

	onMount(() => {
		const video = getVideo();
		previews = videoPreviews(video.src, image => frame = image);
		function update() {
			duration = Number.isFinite(video.duration) ? video.duration : 0;
			time = video.currentTime;
		}
		update();
		video.addEventListener('durationchange', update);
		video.addEventListener('timeupdate', update);
		const controller = new AbortController();
		requestJson('/api/media/media-faces?timeline=1&url=' + encodeURIComponent(url), { signal: controller.signal, cache: 'no-store' })
			.then(data => {
				if (controller.signal.aborted) return;
				for (const person of data.persons || []) names[person.id] = person.name || 'Unnamed';
				samples = data.detections || [];
			})
			.catch(() => { /* Face lookup is optional. Seeking still works. */ });
		return () => {
			controller.abort();
			previews.destroy();
			video.removeEventListener('durationchange', update);
			video.removeEventListener('timeupdate', update);
		};
	});

	/** @param {number} seconds */
	function preview(seconds) {
		if (target === seconds) return;
		target = seconds;
		previews.preview(seconds);
	}

	function hide() {
		target = null;
		previews.cancel();
	}

	/** @param {number} seconds */
	function seek(seconds) {
		const video = getVideo();
		video.pause();
		video.currentTime = time = seconds;
		preview(seconds);
	}

	/** @param {Sample} sample */
	function jump(sample) {
		selected = sample.personId;
		seek(sample.frameSec);
	}
</script>

{#if duration > 0}
	<div class="timeline">
		<div class="timeline-track">
			<div class="rail">
				{#if target !== null}
					<div class="timeline-preview" style:left={`clamp(60px, ${100 * target / duration}%, 100% - 60px)`}>
						{#if frame}<img src={frame} alt="" />{/if}
						{formatClock(target)}
					</div>
				{/if}
				<input type="range" aria-label="Seek video" min="0" max={duration} step="0.1" value={time} aria-valuetext={formatClock(time)}
					onpointermove={event => {
						const rect = event.currentTarget.getBoundingClientRect();
						preview(Math.min(duration, Math.max(0, Math.round((event.clientX - rect.left) / rect.width * duration * 10) / 10)));
					}}
					onpointerleave={hide} onblur={hide} oninput={event => seek(event.currentTarget.valueAsNumber)} />
			</div>
			<button type="button" onclick={capture}>Capture at {formatClock(time)}</button>
		</div>
		{#if visible.length}
			<div class="timeline-samples">
				<span>Sampled faces</span>
				{#each visible as sample}
					{@const name = names[sample.personId] || 'Unnamed'}
					<button type="button" aria-label={`${name} at ${formatClock(sample.frameSec)}`} aria-pressed={selected === sample.personId} onclick={() => jump(sample)} onblur={hide}>
						{#if sample.cropUrl}<img src={sample.cropUrl} alt="" />{/if}
						{name} · {formatClock(sample.frameSec)}
					</button>
				{/each}
				{#if selected}
					<button type="button" disabled={!previous} onclick={() => previous && jump(previous)} onblur={hide}>Previous detection</button>
					<button type="button" disabled={!next} onclick={() => next && jump(next)} onblur={hide}>Next detection</button>
				{/if}
			</div>
		{/if}
	</div>
{/if}

<style>
	.timeline { width: min(100%, 920px); color: white; font-size: 12px; }
	.timeline-track, .timeline-samples, button { display: flex; align-items: center; gap: 8px; white-space: nowrap; }
	.rail { position: relative; display: flex; flex: 1; min-width: 0; }
	.timeline-samples { overflow-x: auto; padding-block: 4px; }
	input { flex: 1; min-width: 0; cursor: pointer; }
	button { background: #252529; color: inherit; border: 1px solid #52525b; border-radius: 8px; padding: 5px 8px; cursor: pointer; }
	button[aria-pressed="true"] { background: #234775; border-color: #9eceff; }
	button:disabled { opacity: .5; cursor: default; }
	.timeline-samples img { width: 28px; height: 28px; border-radius: 50%; object-fit: cover; }
	.timeline-preview { position: absolute; bottom: 100%; transform: translateX(-50%); background: #111; padding: 5px; border-radius: 6px; text-align: center; pointer-events: none; }
	.timeline-preview img { display: block; max-width: min(192px, 40vw); }
</style>
