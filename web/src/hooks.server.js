import { redirect } from '@sveltejs/kit';
import { legacyPageRedirect } from '#lib/legacy-redirects.js';

/** @type {import('@sveltejs/kit/hooks').Handle} */
export async function handle({ event, resolve }) {
  const location = legacyPageRedirect(event.url);
  if (location) redirect(307, location);
  return resolve(event);
}
