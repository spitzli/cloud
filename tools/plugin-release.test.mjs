import {expect, test} from 'bun:test';
import {nextVersion} from './plugin-release.mjs';
test('semantic release uses the strongest plugin change',async()=>{
  expect(await nextVersion('0.1.0',['docs: update'])).toBeNull();
  expect(await nextVersion('0.1.0',['fix(vm): status'])).toBe('0.1.1');
  expect(await nextVersion('0.1.0',['feat: expose service','fix: data'])).toBe('0.2.0');
  expect(await nextVersion('0.2.0',['feat!: replace contract'])).toBe('0.3.0');
  expect(await nextVersion('1.2.0',['feat!: replace contract'])).toBe('2.0.0');
});
test('legacy SDK publish commands cannot publish packages',()=>{
  for(const action of ['publish-npm', 'publish-rust']) {
    const result = Bun.spawnSync([process.execPath, 'tools/plugin-release.mjs', action]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain('manual Core release workflow');
  }
});
