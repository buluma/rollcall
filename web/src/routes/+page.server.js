import { redirect } from '@sveltejs/kit';

export function load({ url }) {
	const tab = url.searchParams.get('tab');
	if (tab && tab !== 'people') redirect(307, `/index.html${url.search}`);
}
