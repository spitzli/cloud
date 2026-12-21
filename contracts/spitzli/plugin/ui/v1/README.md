# Host-rendered plugin metadata

The operator discovers its installation navigation from Core's private
catalog. It uses only approved titles, version strings, scope IDs, action
schemas and release metadata. The host controls the routes, styles and
form submissions. No third-party HTML, JavaScript or callback URL runs
in the operator origin. The [project bridge](bridge.schema.json) remains
the separate contract for approved customer project frames.

## Release gettext domains

Core uses the plugin ID as its unique gettext domain and pins the
catalog with the rest of the approved package. A release supplies the
top-level `translations` member. Core resolves it to
[ui.domain and ui.translations](catalog-ui.schema.json). The operator
accepts translations only when the domain exactly matches the plugin ID.
Locales follow the current operator request, falling back to English.
Use English message IDs for plugin and action titles, field titles and
descriptions. Do not translate customer names, values, identifiers, enum
values, handles or data returned by actions.

For example, a plugin can keep a JSON array of its public message IDs in
`labels.json` and its own German PO in `locale/de.po`. Compile the catalog
with GNU gettext and Python 3 before pinning the release package.

```sh
python3 contracts/spitzli/plugin/ui/v1/messages.py labels.json locale/de.po > translations.json
```

Include the generated map in the package as `translations`. For example:

```json
{
  "de": {
    "Backups": "Sicherungen",
    "Retention": "Aufbewahrung",
    "Run backup": "Sicherung starten"
  }
}
```

Only the current release's catalog is used. Changing it changes the
package digest and requires a newly approved release. The host's own
`plugins` domain is independent of every release. Regenerate it with
`python3 apps/operator/locale/plugins/compile.py` and complete the German
translations in `apps/operator/locale/plugins/de.po`.

## Form profile

| JSON Schema | Host control |
| --- | --- |
| string | Text field with optional length bound |
| boolean | Explicit yes/no choice |
| enum | Approved literal choice |
| integer or number | Numeric field with range hints |
| object, array, local reference or union | JSON textarea |
| const or readOnly | Preserved fixed value, no editable field |
| writeOnly, credential field or password | Rejected from ordinary inputs |

The operator binds fields to the release and schema on each request. It
declines unsafe number conversions and validates structured input locally
with the existing Ajv library. Core is authoritative for authorization,
formats and semantic validation. A release that removes settings requires
explicit review during upgrade. A credential is selected only through a
separate slot and alias, never through an ordinary value field.
