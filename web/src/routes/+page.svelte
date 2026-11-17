<script>
	import { onMount } from 'svelte';

	let apiState = $state('Checking Rollcall API…');
	let apiReachable = $state(false);

	onMount(async () => {
		try {
			const response = await fetch('/api/auth/status', { credentials: 'same-origin' });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const auth = await response.json();
			apiReachable = true;
			apiState = auth.configured ? 'API online · sign-in required' : 'API online';
		} catch {
			apiState = 'API unavailable';
		}
	});
</script>

<svelte:head>
	<title>Rollcall</title>
	<meta
		name="description"
		content="Rollcall's new web client, served separately from its media and indexing backend."
	/>
</svelte:head>

<main>
	<header>
		<a class="brand" href="/" aria-label="Rollcall home">rollcall<span>.</span></a>
		<div class="service-state" class:online={apiReachable} role="status" aria-live="polite">
			<span class="indicator" aria-hidden="true"></span>
			{apiState}
		</div>
	</header>

	<section class="intro" aria-labelledby="page-title">
		<p class="eyebrow">PEOPLE · MEDIA · CONTEXT</p>
		<h1 id="page-title">Your media,<br />with the people in it.</h1>
		<p class="description">
			The new Rollcall interface is taking shape. The existing API, library, and authentication
			services continue to run independently behind the same origin.
		</p>
		<div class="progress-card">
			<div class="progress-copy">
				<strong>Interface migration started</strong>
				<span>Next up: bring the People view across, then migrate the shared navigation.</span>
			</div>
			<span class="badge">IN PROGRESS</span>
		</div>
	</section>

	<footer>
		<span>ROLLCALL WEB</span>
		<span>Media processing stays in the Rollcall service.</span>
	</footer>
</main>

<style>
	:global(*) {
		box-sizing: border-box;
	}

	:global(body) {
		margin: 0;
		background: #f5f5f7;
		color: #1c1c1e;
		font-family:
			Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
	}

	main {
		min-height: 100svh;
		display: flex;
		flex-direction: column;
		padding: 32px clamp(24px, 7vw, 104px) 24px;
	}

	header,
	footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 20px;
	}

	.brand {
		color: inherit;
		font-size: 22px;
		font-weight: 750;
		letter-spacing: -1.1px;
		text-decoration: none;
	}

	.brand span {
		color: #dc2626;
	}

	.service-state {
		display: flex;
		align-items: center;
		gap: 9px;
		color: #73737a;
		font-size: 13px;
	}

	.indicator {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: #a1a1aa;
	}

	.online .indicator {
		background: #16a34a;
	}

	.intro {
		width: min(100%, 760px);
		margin: auto 0;
		padding: 100px 0;
	}

	.eyebrow,
	footer {
		color: #73737a;
		font-size: 11px;
		font-weight: 650;
		letter-spacing: 0.12em;
	}

	h1 {
		margin: 24px 0;
		font-size: clamp(48px, 8vw, 88px);
		font-weight: 680;
		letter-spacing: -0.075em;
		line-height: 0.98;
	}

	.description {
		max-width: 580px;
		color: #66666d;
		font-size: 17px;
		line-height: 1.7;
	}

	.progress-card {
		margin-top: 42px;
		padding: 20px 22px;
		border: 1px solid #dedee2;
		border-radius: 12px;
		background: #fff;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 20px;
	}

	.progress-copy {
		display: grid;
		gap: 6px;
	}

	.progress-copy span {
		color: #73737a;
		font-size: 13px;
		line-height: 1.5;
	}

	.badge {
		flex: 0 0 auto;
		padding: 7px 9px;
		border-radius: 6px;
		background: #fef2f2;
		color: #b91c1c;
		font-size: 10px;
		font-weight: 700;
		letter-spacing: 0.08em;
	}

	footer {
		padding-top: 18px;
		border-top: 1px solid #dedee2;
		font-weight: 500;
		letter-spacing: 0.04em;
	}

	@media (prefers-color-scheme: dark) {
		:global(body) {
			background: #121214;
			color: #f0f0f2;
		}

		.service-state,
		.eyebrow,
		.description,
		.progress-copy span,
		footer {
			color: #9a9aa0;
		}

		.progress-card {
			border-color: #303034;
			background: #1c1c1f;
		}
	}

	@media (max-width: 560px) {
		main {
			padding: 24px 20px 18px;
		}

		.intro {
			padding: 72px 0;
		}

		.progress-card {
			align-items: flex-start;
			flex-direction: column;
		}

		footer {
			align-items: flex-start;
			flex-direction: column;
			gap: 8px;
		}
	}
</style>
