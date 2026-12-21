import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fromBinary } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';

const json = path => JSON.parse(readFileSync(path, 'utf8'));
const catalog = json('packages/providers/catalog.json');
const sources = json('packages/providers/sources.json');
const {version} = json('sdk/version.json');

test('Cargo crates are independently packageable at the shared SDK version', () => {
  const metadata = JSON.parse(execFileSync('cargo', [
    'metadata', '--offline', '--locked', '--format-version', '1', '--no-deps',
    '--manifest-path', 'sdk/rust/Cargo.toml',
  ], {encoding: 'utf8'}));
  expect(metadata.packages.map(pkg => pkg.name).sort()).toEqual(Object.keys(catalog).map(id => 'spitzli-' + id).sort());
  for (const pkg of metadata.packages) {
    expect(pkg.version).toBe(version);
    expect(pkg.license).toBe('Apache-2.0');
    expect(pkg.publish).toBeNull();
    expect(pkg.dependencies.every(dep => !dep.path && dep.source?.startsWith('registry+'))).toBeTrue();
  }
});

for (const [id, services] of Object.entries(catalog)) {
  test(id + ' has a complete descriptor with precisely its own services', () => {
    const {file} = fromBinary(FileDescriptorSetSchema, readFileSync('sdk/rust/' + id + '/descriptor.bin'));
    const names = new Set(file.map(f => f.name));
    expect(names.size).toBe(file.length);
    const paths = Array.isArray(sources[id]) ? sources[id] : services.map(() => sources[id]);
    expect(paths.every(path => names.has(path))).toBeTrue();
    expect(file.every(f => f.dependency.every(dep => names.has(dep)))).toBeTrue();
    expect(file.flatMap(f => f.service.map(s => f.name + '/' + s.name)).sort())
      .toEqual(services.map((service, i) => paths[i] + '/' + service).sort());
  });
}

test('Stripe exposes its own operator service alongside the shared payment RPCs', () => {
  const descriptor = readFileSync('sdk/rust/stripe/descriptor.bin');
  const {file} = fromBinary(FileDescriptorSetSchema, descriptor);
  expect(file.flatMap(f => f.service.map(s => f.package + '.' + s.name)).sort())
    .toEqual(['spitzli.billing.v1.Payment', 'spitzli.stripe.v1.Billing']);
});
