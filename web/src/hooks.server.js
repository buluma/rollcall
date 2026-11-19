import { redirect } from '@sveltejs/kit';

/**
 * Old bookmarks point at the retired legacy pages. `/index.html?tab=…` keeps its
 * query so the root route's tab redirects still apply; `/person.html?id=…`
 * becomes the person route, carrying any other parameters along.
 *
 * @param {URL} url
 * @returns {string | null}
 */
export function legacyPageRedirect(url) {
  if (url.pathname === '/index.html') return `/${url.search}`;
  if (url.pathname !== '/person.html') return null;
  const params = new URLSearchParams(url.searchParams);
  const id = params.get('id');
  params.delete('id');
  if (!id) return '/';
  const query = params.toString();
  return `/person/${encodeURIComponent(id)}${query ? `?${query}` : ''}`;
}

/** @type {import('@sveltejs/kit/hooks').Handle} */
export async function handle({ event, resolve }) {
  const location = legacyPageRedirect(event.url);
  if (location) redirect(307, location);
  return resolve(event);
}
