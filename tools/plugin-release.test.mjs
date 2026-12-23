import {expect, test} from 'bun:test';
import {nextVersion, verifyExisting} from './plugin-release.mjs';
test('semantic release uses the strongest plugin change',async()=>{
  expect(await nextVersion('0.1.0',['docs: update'])).toBeNull();
  expect(await nextVersion('0.1.0',['fix(vm): status'])).toBe('0.1.1');
  expect(await nextVersion('0.1.0',['feat: expose service','fix: data'])).toBe('0.2.0');
  expect(await nextVersion('1.2.0',['feat!: replace contract'])).toBe('2.0.0');
});
test('retries skip identical releases only',()=>{
  expect(verifyExisting('pkg','hash',undefined)).toBeFalse();
  expect(verifyExisting('pkg','hash','hash')).toBeTrue();
  expect(()=>verifyExisting('pkg','hash','different')).toThrow();
  expect(()=>verifyExisting('pkg','hash',null)).toThrow();
});
