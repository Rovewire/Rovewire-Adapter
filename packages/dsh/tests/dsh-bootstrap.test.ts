import assert from 'node:assert/strict';
import { test } from 'node:test';

const { kernelProfile } = await import(new URL('../../../scripts/bootstrap.mjs', import.meta.url).href);
const legacy = { name: '@deepseek-ai/dsh', version: '0.2.2-rc.5', engines: { node: '>=24.9.0' } };
const candidates = ['0.3.0-rc.4', '0.3.0-rc.5'].map(version =>
  ({ ...legacy, version, engines: { node: '^24.22.3 || >=26.13.1' } }));
const runtime = (node = '24.24.0') => ({ platform: 'win32', arch: 'x64', versions: { modules: '137', node } });

test('the managed DSH kernel accepts only reviewed versions, runtimes and native ABIs', () => {
  for (const node of ['24.17.0', '24.22.1', '24.24.0']) kernelProfile(legacy, runtime(node));
  for (const pkg of candidates) {
    kernelProfile(pkg, runtime());
    for (const node of ['24.17.0', '24.22.1', '24.22.3', '24.24.1', '26.13.1']) {
      assert.throws(() => kernelProfile(pkg, runtime(node)), /incompatible_kernel/);
    }
    for (const invalid of [
      { name: 'dsh' }, { version: '0.3.0-rc.3' }, { version: '0.4.0-alpha.2' },
      { engines: legacy.engines }, { engines: undefined },
    ]) assert.throws(() => kernelProfile({ ...pkg, ...invalid }, runtime()), /incompatible_kernel/);
  }
  for (const pkg of [legacy, ...candidates]) {
    for (const invalid of [
      { platform: 'linux' }, { arch: 'arm64' }, { versions: { node: '24.24.0', modules: '136' } },
    ]) assert.throws(() => kernelProfile(pkg, { ...runtime(), ...invalid }), /incompatible_kernel/);
  }
});

for (const pkg of candidates) test(`DSH ${pkg.version} selects the live model service independently of legacy DSH`, async () => {
  const required = ['workspaceRegistry', 'sessionQuery', 'sessionController'];
  const old = kernelProfile(legacy, runtime());
  const next = kernelProfile(pkg, runtime());
  assert.deepEqual(old.inject, required);
  assert.deepEqual(next.inject, [...required, 'modelController']);
  const sessionController = {
    modelCatalog() {
      assert.equal(this, sessionController);
      return { routableProviders: ['legacy'] };
    },
  };
  const modelController = {
    providers: [] as string[],
    catalog() {
      assert.equal(this, modelController);
      return { routableProviders: [...this.providers] };
    },
  };
  const ctx = { sessionController, modelController };
  assert.deepEqual(await old.catalog(ctx), { routableProviders: ['legacy'] });
  assert.deepEqual(await next.catalog(ctx), { routableProviders: [] });
  modelController.providers.push('configured');
  assert.deepEqual(await next.catalog(ctx), { routableProviders: ['configured'] });
  assert.throws(() => next.catalog({ sessionController }), TypeError);
});
