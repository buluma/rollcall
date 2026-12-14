import { redirect } from '@sveltejs/kit';

// Backfills and monitoring moved into a tab on /downloads; keep old links working.
export function load() {
  redirect(307, '/downloads?tab=profiles');
}
