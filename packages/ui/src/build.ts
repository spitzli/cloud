import { createHash } from 'node:crypto';
import { PLUGIN_DOCUMENT_PREFIX, PLUGIN_DOCUMENT_SUFFIX, UI_LIBRARY_VERSION, UI_STYLES } from './styles';

export interface PluginDocument {
  html: string;
  sha256: string;
  uiLibrary: string;
  csp: { scriptSha256: string; styleSha256: string };
}

export async function buildPlugin(entrypoint: string): Promise<PluginDocument> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: 'browser',
    format: 'iife',
    minify: true,
  });
  const [artifact] = result.outputs;
  if (!result.success || result.outputs.length !== 1 || artifact?.kind !== 'entry-point' || !artifact.path.endsWith('.js')) {
    throw new Error('A Spitzli UI page must compile into one self-contained JavaScript entry');
  }
  const script = (await artifact.text()).replace(/\r\n?/g, '\n');
  // Literal HTML markers can change how the document parser reads an inline script.
  if (/<\/script|<!--/i.test(script) || script.includes('\0')) {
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
