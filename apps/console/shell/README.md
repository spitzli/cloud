# Console and operator shell

Both Bun request handlers share `src/routes/+page.svelte`. The host supplies
a fresh page model after checking its session and permissions. This route
renders the entry page, navigation, active location, logout form and headings
on the server. It has no client hydration or prerendered user data.

The existing page controllers own their forms and page-specific HTML.
`content` and `wordmark` are already-escaped, trusted HTML fragments from
these views. Keep other values as typed props. Never forward a request,
session object or untrusted HTML as a page model.

Run these commands from the Cloud checkout after changing the page.

```sh
bun run --cwd apps/console/shell generate
bun run --cwd apps/console/shell check
bun run --cwd apps/console/shell build
bun test apps/console apps/operator
```

The generated server module is checked in so synchronous `page()` calls
and standalone Bun server bundles require no Vite build at startup.
Commit the page and its regenerated module together. The Bun adapters
retain the original shared stylesheet, response headers, mount rewriting
and authentication checks. The build also renders the Kit route with
synthetic request-local platform data and checks agreement with Bun SSR.
Requests without the host's model receive 404.
