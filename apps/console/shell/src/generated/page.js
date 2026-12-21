// Generated from src/routes/+page.svelte by bun generate.ts.
import * as $ from 'svelte/internal/server';

function icon($$renderer, name) {
	$$renderer.push(`<span aria-hidden="true" class="sz-icon"${$.attr('data-icon', name)}></span>`);
}

export default function _page($$renderer, $$props) {
	$$renderer.component(($$renderer) => {
		let { data } = $$props;

		function current(href) {
			if (data.path === href) return 'page';
			if (href === '/account' || !data.path.startsWith(href + '/')) return undefined;

			const deeper = data.links.some(([other]) => other.length > href.length && (data.path === other || data.path.startsWith(other + '/')));

			return deeper ? undefined : 'location';
		}

		function brand($$renderer) {
			$$renderer.push(`<a class="brand"${$.attr('href', data.home)}>${$.html(data.wordmark)}</a>`);
		}

		function signOut($$renderer) {
			if (data.options.logout) {
				$$renderer.push(`<!--[0--><form method="post" action="/logout">`);

				if (data.options.logout !== true) {
					$$renderer.push(`<!--[0--><input type="hidden" name="csrf"${$.attr('value', data.options.logout.csrf)}/>`);
				} else {
					$$renderer.push('<!--[-1-->');
				}

				$$renderer.push(`<!--]--> <button type="submit" class="secondary">${$.escape(data.copy.signOut)}</button></form>`);
			} else {
				$$renderer.push('<!--[-1-->');
			}

			$$renderer.push(`<!--]-->`);
		}

		function heading($$renderer) {
			$$renderer.push(`<h1>${$.escape(data.title)}</h1>`);
		}

		function body($$renderer) {
			if (data.options.refresh || data.options.action || data.options.primary) {
				$$renderer.push(`<!--[0--><div class="page-heading">`);
				heading($$renderer);
				$$renderer.push(`<!----> <div class="page-actions">`);

				if (data.options.refresh) {
					$$renderer.push(`<!--[0--><button hidden="" type="button" class="secondary"${$.attr('data-refresh', data.options.refresh)}></button>`);
				} else {
					$$renderer.push('<!--[-1-->');
				}

				$$renderer.push(`<!--]--> `);

				if (data.options.action) {
					$$renderer.push(`<!--[0--><a class="sz-button" data-drawer-link="" data-variant="primary"${$.attr('href', data.options.action.href)}>`);
					icon($$renderer, 'plus');
					$$renderer.push(`<!---->${$.escape(data.options.action.label)}</a>`);
				} else {
					$$renderer.push('<!--[-1-->');
				}

				$$renderer.push(`<!--]--></div></div>`);
			} else {
				$$renderer.push('<!--[-1-->');
				heading($$renderer);
			}

			$$renderer.push(`<!--]--> ${$.html(data.content)}`);
		}

		$$renderer.push(`<a class="skip" href="#content">${$.escape(data.copy.skip)}</a> `);

		if (data.path === '/' && !data.error) {
			$$renderer.push(`<!--[0--><div${$.attr_class($.clsx(data.branded ? 'entry custom' : 'entry'))}><header>`);
			brand($$renderer);
			$$renderer.push(`<!----> `);

			if (!data.branded) {
				$$renderer.push(`<!--[0--><div class="hub"></div> <p>${$.escape(data.copy.headline)}<br/><span>${$.escape(data.copy.subline)}</span></p>`);
			} else {
				$$renderer.push('<!--[-1-->');
			}

			$$renderer.push(`<!--]--></header> <main id="content"><div>`);
			body($$renderer);
			$$renderer.push(`<!----></div></main></div>`);
		} else {
			$$renderer.push(`<!--[-1--><div class="shell"><div class="rail"><div class="rail-content">`);
			brand($$renderer);
			$$renderer.push(`<!----> <nav class="sidebar"${$.attr('aria-label', data.copy.navigation)}><!--[-->`);

			const each_array = $.ensure_array_like(data.links);

			for (let $$index = 0, $$length = each_array.length; $$index < $$length; $$index++) {
				let [href, glyph, label] = each_array[$$index];

				$$renderer.push(`<a class="sz-nav-item"${$.attr('href', href)}${$.attr('aria-current', current(href))}>`);
				icon($$renderer, glyph);
				$$renderer.push(`<!---->${$.escape(label)}</a>`);
			}

			$$renderer.push(`<!--]--></nav></div></div> `);

			if (data.options.parent) {
				$$renderer.push(`<!--[0--><header><a class="area back"${$.attr('href', data.options.parent.href)}>`);
				icon($$renderer, 'chevron-row');
				$$renderer.push(`<!---->${$.escape(data.options.parent.label)}</a>`);
				signOut($$renderer);
				$$renderer.push(`<!----></header>`);
			} else {
				$$renderer.push(`<!--[-1--><header><a class="area"${$.attr('href', data.home)}>`);
				icon($$renderer, data.operator ? 'settings' : 'profile');
				$$renderer.push(`<!---->${$.escape(data.copy.area)}</a>`);
				signOut($$renderer);
				$$renderer.push(`<!----></header>`);
			}

			$$renderer.push(`<!--]--> <main id="content"${$.attr_class($.clsx(data.error ? 'error' : undefined))}>`);
			body($$renderer);
			$$renderer.push(`<!----></main></div>`);
		}

		$$renderer.push(`<!--]-->`);
	});
}
