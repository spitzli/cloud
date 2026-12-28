import { createHash } from 'node:crypto';
import { PLUGIN_DOCUMENT_PREFIX, PLUGIN_DOCUMENT_SUFFIX, UI_LIBRARY_VERSION, UI_STYLES, hasUnsafeInlineScript } from './styles.js';

export interface PluginDocument {
  html: string;
  sha256: string;
  uiLibrary: string;
  csp: { scriptSha256: string; styleSha256: string };
}

export async function buildPlugin(entrypoint: string, plugins: Bun.BunPlugin[] = []): Promise<PluginDocument> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: 'browser',
    format: 'iife',
    minify: true,
    plugins,
  });
  const [artifact] = result.outputs;
  if (!result.success || result.outputs.length !== 1 || artifact?.kind !== 'entry-point' || !artifact.path.endsWith('.js')) {
    throw new Error('A Spitzli UI page must compile into one self-contained JavaScript entry');
  }
  return pluginDocument(await artifact.text());
}

/** Wrap one browser script in the exact document and hash profile accepted by the Console. */
export function pluginDocument(source: string): PluginDocument {
  const script = source.replace(/\r\n?/g, '\n');
  if (!script.trim()) throw new Error('Empty UI plugin script');
  if (hasUnsafeInlineScript(script)) {
    throw new Error('JavaScript entry contains an HTML script marker or NUL byte');
  }
  const html = PLUGIN_DOCUMENT_PREFIX + script + PLUGIN_DOCUMENT_SUFFIX;
  return {
    html,
    sha256: createHash('sha256').update(html).digest('hex'),
    uiLibrary: UI_LIBRARY_VERSION,
    csp: {
      scriptSha256: createHash('sha256').update(script).digest('base64'),
      styleSha256: createHash('sha256').update(UI_STYLES).digest('base64'),
    },
  };
}
