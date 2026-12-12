<script>
	import { page } from '$app/state';
	let notFound = $derived(page.status === 404);
	let canRetry = $derived(page.status >= 500 && page.status < 600);
</script>
<svelte:head><title>{notFound ? 'Page not found' : 'Something went wrong'} · Rollcall</title></svelte:head>
<main class="error-page"><div class="content">
	<div class="illustration" aria-hidden="true">
		<div class="orbit orbit-one"></div><div class="orbit orbit-two"></div>
		<div class="photo back"><svg viewBox="0 0 120 120" fill="none"><circle cx="60" cy="46" r="17" /><path d="M28 103c3-21 15-32 32-32s29 11 32 32" /></svg></div>
		<div class="photo front"><svg viewBox="0 0 120 120" fill="none"><circle cx="60" cy="46" r="17" /><path d="M28 103c3-21 15-32 32-32s29 11 32 32" /></svg></div>
		<div class="search-mark"><svg viewBox="0 0 48 48" fill="none"><circle cx="20" cy="20" r="11" /><path d="m28 28 10 10" /></svg></div>
		<span class="spark one">✦</span><span class="spark two">✳</span><span class="spark three">✦</span>
	</div>
	<p class="eyebrow">{notFound ? 'ERROR 404 · PAGE NOT FOUND' : `ERROR ${page.status}`}</p>
	<h1>{notFound ? 'This page slipped out of frame.' : 'Something went out of focus.'}</h1>
	<p class="description">{notFound ? 'We couldn’t find the page you’re looking for. It may have moved, or the link might have a typo.' : canRetry ? 'We couldn’t load this page. Try again, or head back to your library.' : 'We couldn’t load this page.'}</p>
	<div class="actions">
		{#if canRetry}
			<button type="button" class="primary" onclick={() => window.location.reload()}>Try again</button>
		{/if}
		<a class={canRetry ? 'secondary' : 'primary'} href="/">Back to people <span aria-hidden="true">→</span></a>
		<a class="secondary" href="/library">Browse library</a>
	</div>
	<p class="hint">Your collection is right where you left it.</p>
</div></main>
<style>
	.error-page { min-height:calc(100dvh - 48px); display:grid; place-items:center; padding:48px 24px; overflow:hidden; }
	.content { width:min(100%, 560px); text-align:center; }
	.illustration { position:relative; width:260px; height:225px; margin:0 auto 34px; }
	.orbit { position:absolute; inset:11px 25px; border:1px solid color-mix(in srgb, var(--accent) 15%, transparent); border-radius:50%; }
	.orbit-two { inset:31px 44px; border-style:dashed; transform:rotate(-25deg); }
	.photo { position:absolute; width:116px; height:140px; padding:11px 11px 27px; border:1px solid var(--border); border-radius:9px; background:var(--card-bg); box-shadow:0 15px 35px rgba(0,0,0,.18); }
	.photo svg { width:100%; height:100%; border-radius:4px; background:color-mix(in srgb, var(--accent) 10%, var(--bg)); stroke:color-mix(in srgb, var(--accent) 48%, var(--muted)); stroke-width:4; }
	.back { left:47px; top:40px; transform:rotate(-15deg); }.front { left:98px; top:25px; transform:rotate(9deg); }
	.search-mark { position:absolute; display:grid; place-items:center; width:64px; height:64px; right:28px; bottom:13px; border:5px solid var(--bg); border-radius:50%; background:var(--accent); box-shadow:0 8px 24px color-mix(in srgb, var(--accent) 30%, transparent); }
	.search-mark svg { width:38px; height:38px; stroke:white; stroke-width:3; stroke-linecap:round; }
	.spark { position:absolute; color:var(--accent); }.one { top:22px; left:38px; font-size:20px; }.two { top:58px; right:16px; font-size:17px; }.three { bottom:19px; left:36px; font-size:13px; }
	.eyebrow { margin:0 0 14px; color:var(--accent); font-size:11px; font-weight:700; letter-spacing:.16em; }
	h1 { margin:0; color:var(--text); font-size:clamp(28px, 4vw, 42px); line-height:1.13; letter-spacing:-.045em; }
	.description { max-width:420px; margin:18px auto 0; color:var(--muted); font-size:15px; line-height:1.7; }
	.actions { display:flex; justify-content:center; flex-wrap:wrap; gap:10px; margin-top:28px; }
	.actions :is(a, button) { display:inline-flex; align-items:center; justify-content:center; gap:18px; min-height:44px; padding:0 18px; border:1px solid var(--border); border-radius:8px; font-size:13px; font-weight:700; text-decoration:none; transition:transform .15s, background .15s; }
	.actions :is(a, button):hover { transform:translateY(-2px); }.actions :is(a, button):focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
	.actions button { font-family:inherit; cursor:pointer; }
	.actions .primary { color:white; background:var(--accent); border-color:var(--accent); }.actions .secondary { color:var(--text); background:var(--card-bg); }
	.hint { margin:32px 0 0; color:var(--muted); font-size:12px; }
	@media (prefers-reduced-motion:reduce) { .actions :is(a, button) { transition:none; } }
	@media (max-width:480px) { .error-page { min-height:75dvh; padding:36px 18px; }.illustration { transform:scale(.85); margin-bottom:8px; } }
</style>
