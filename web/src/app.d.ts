// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }
}

// Custom window events dispatched by the app (see rollcall-api.js
// notifyMediaChanged and the command palette opener), so
// <svelte:window on…> handlers for them type-check.
declare module 'svelte/elements' {
  interface SvelteWindowAttributes {
    'onrollcall-open-palette'?: (event: Event) => unknown;
    'onrollcall-media-changed'?: (event: CustomEvent<{ source?: symbol }>) => unknown;
  }
}

export {};
