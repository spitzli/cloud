// Stage only published artifacts. Leave workspace exports, links and versions untouched.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = dirname(import.meta.dirname);
const { values } = parseArgs({options: { check: {type: 'boolean'}, out: {type: 'string'} }});
const output = resolve(values.out ?? join(root, 'target/plugin-sdks'));
const temp = mkdtempSync(join(tmpdir(), 'plugin-pack-'));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const providers = read(join(root, 'packages/providers/catalog.json'));
const inputs = [...Object.keys(providers).map(id => 'providers/' + id), 'plugin', 'sandbox'].map(path => {
  const src = join(root, 'packages', path);
  const pkg = read(join(src, 'package.json'));
  return { src, pkg, dir: join(temp, 'staging', pkg.name), generated: path.startsWith('providers/') };
});
const versions = new Map(inputs.map(({pkg}) => [pkg.name, pkg.version]));
const tsc = join(root, 'node_modules/typescript/bin/tsc');
const npm = (cwd, ...args) => execFileSync('npm', [...args, '--ignore-scripts', '--no-audit', '--no-fund', '--offline'], {
  cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
});

function stage({ src, pkg, dir, generated }) {
  if (pkg.repository?.url !== "git+https://github.com/spitzli/cloud.git") throw Error("Wrong registry provenance: "+pkg.name);
  mkdirSync(dir, {recursive: true});
  if (generated) {
    for (const file of pkg.files) cpSync(join(src, file), join(dir, file), {recursive: true});
  } else {
    // Compile from the public entry so local tests and CLI-only files stay out.
    const config = join(dir, 'tsconfig.json');
    write(config, {
      compilerOptions: {
        module: 'ESNext', moduleResolution: 'Bundler', target: 'ES2022',
        declaration: true, strict: true, noUncheckedIndexedAccess: true,
        skipLibCheck: true, resolveJsonModule: true, types: [],
        rootDir: join(src, 'src'), outDir: join(dir, 'dist'),
        paths: { '@spitzli/plugin': [join(temp, 'staging/@spitzli/plugin/dist/index.d.ts')] },
      },
      files: [join(src, 'src/index.ts')],
    });
    execFileSync(process.execPath, [tsc, '-p', config], {stdio: 'inherit'});
    if(pkg.name==="@spitzli/sandbox")cpSync(join(src,"src/validators.js"),join(dir,"dist/validators.js"));
    rmSync(config);
    pkg.exports = { '.': {types: './dist/index.d.ts', default: './dist/index.js'} };
    pkg.files = ['dist'];
  }
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    if (!version.startsWith('workspace:')) continue;
    if (version !== 'workspace:*' || !versions.has(name)) throw Error('Unresolved workspace dependency ' + name);
    pkg.dependencies[name] = versions.get(name);
  }
  write(join(dir, 'package.json'), pkg);
  cpSync(join(root, 'LICENSES/Apache-2.0.txt'), join(dir, 'LICENSE'));
  if (existsSync(join(src, 'README.md'))) cpSync(join(src, 'README.md'), join(dir, 'README.md'));
}

// Supply already installed external dependencies to npm as local files. They
// are consumed only in the temporary project and never redistributed.
function dependencies() {
  const paths = new Map();
  function visit(name, from) {
    if (versions.has(name) || paths.has(name)) return;
    let base = from;
    while (!existsSync(join(base, 'node_modules', name, 'package.json'))) {
      if (base === dirname(base)) throw Error('Missing local dependency ' + name);
      base = dirname(base);
    }
    const dir = realpathSync(join(base, 'node_modules', name));
    paths.set(name, dir);
    for (const child of Object.keys(read(join(dir, 'package.json')).dependencies ?? {})) visit(child, dir);
  }
  for (const {src, pkg} of inputs) for (const dep of Object.keys(pkg.dependencies)) visit(dep, src);
  visit('@types/node', root);
  return [...paths.values()];
}

function check(archives) {
  const cwd = join(temp, 'consumer');
  mkdirSync(cwd);
  write(join(cwd, 'package.json'), {name: 'sdk-smoke', private: true, type: 'module'});
  npm(cwd, 'install', '--install-links', '--package-lock=false', ...archives, ...dependencies());
  cpSync(join(root, 'tests/plugin-sdk-node.ts'), join(cwd, 'plugin-sdk-node.ts'));
  const source = `
import "./plugin-sdk-node.js";
import { VirtualMachines } from "@spitzli/hetzner";
import { defineSandbox, createPluginContext } from "@spitzli/plugin";
import { createSandbox } from "@spitzli/sandbox";
import { Billing as StripeBilling } from "@spitzli/stripe";
const {context} = createSandbox({plugins:["hetzner","stripe","billing"]});
const profiles = await context.client(VirtualMachines).listProfiles({});
const stripe = await context.client(StripeBilling).getStatus({});
if (stripe.environment !== "test") throw Error("Wrong Stripe service");
import requests from "@spitzli/billing/requests.json" with {type:"json"};
if (!requests || !defineSandbox || !createPluginContext || !profiles.profiles.length ||
    !VirtualMachines.method.listProfiles) throw Error("Incomplete plugin SDK exports");
` + Object.entries(providers).map(([id, names]) =>
    `import { ${names.map(name => name + ' as ' + id.replaceAll('-', '_') + '_' + name).join(', ')} } from "@spitzli/${id}";
import { createClients as ${id.replaceAll('-', '_')}Clients } from "@spitzli/${id}/node";`
  ).join('\n');
  writeFileSync(join(cwd, 'smoke.ts'), source);
  execFileSync(process.execPath, [tsc, '--strict', '--module', 'nodenext', '--target', 'es2022',
    '--resolveJsonModule', '--verbatimModuleSyntax', 'smoke.ts'], {cwd, stdio: 'inherit'});
  execFileSync(process.execPath, ['smoke.js'], {cwd, stdio: 'inherit'});
}

try {
  for (const input of inputs) stage(input);
  const results = JSON.parse(npm(temp, 'pack', '--json', ...inputs.map(({dir}) => dir)));
  if (results.length !== versions.size) throw Error('Incomplete package set');
  for (const {name, version, files} of results) {
    const pkg = inputs.find(input => input.pkg.name === name)?.pkg;
    if (!pkg || pkg.version !== version) throw Error('Unexpected artifact ' + name);
    for (const file of Object.values(pkg.exports).flatMap(entry => typeof entry === 'string' ? [entry] : Object.values(entry))) {
      if (!files.some(f => './' + f.path === file)) throw Error(name + ' missing ' + file);
    }
  }
  if (values.check) check(results.map(item => join(temp, item.filename)));
  mkdirSync(output, {recursive: true});
  for (const {filename} of results) cpSync(join(temp, filename), join(output, filename));
  write(join(output, 'manifest.json'), results.map(({name, version, filename, integrity}) => ({name, version, filename, integrity})));
  console.log(results.length + ' plugin packages ' + (values.check ? 'verified' : 'packed') + ' in ' + output);
} finally {
  rmSync(temp, {recursive: true, force: true});
}
