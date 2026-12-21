// The issuer only allows external scripts from its own origin. Keep the
// SvelteKit bootloader, inline state and client routing out of these forms.
export const prerender = true;
export const csr = false;
