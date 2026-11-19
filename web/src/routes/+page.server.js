import { redirect } from '@sveltejs/kit';

export function load({ url }) {
  const tab = url.searchParams.get('tab');
  if (tab === 'photos') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/library${query ? `?${query}` : ''}`);
  }
  if (tab === 'favorites') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/favorites${query ? `?${query}` : ''}`);
  }
  if (tab === 'albums') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/albums${query ? `?${query}` : ''}`);
  }
  if (tab === 'vault') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/vault${query ? `?${query}` : ''}`);
  }
  if (tab && ['review', 'unknown', 'inbox'].includes(tab)) {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    if (tab === 'inbox') params.set('queue', 'inbox');
    if (tab === 'unknown') params.set('queue', 'unknown');
    const query = params.toString();
    redirect(307, `/review${query ? `?${query}` : ''}`);
  }
  if (tab === 'duplicates') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/duplicates${query ? `?${query}` : ''}`);
  }
  if (tab === 'maintenance') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/maintenance${query ? `?${query}` : ''}`);
  }
  if (tab === 'following') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/following${query ? `?${query}` : ''}`);
  }
  if (tab === 'overview') {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/overview${query ? `?${query}` : ''}`);
  }
  if (tab) {
    const params = new URLSearchParams(url.searchParams);
    params.delete('tab');
    const query = params.toString();
    redirect(307, `/${query ? `?${query}` : ''}`);
  }
}
