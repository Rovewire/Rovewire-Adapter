/**
 * Plugin configuration for the Gateway transport.
 *
 * These cases pin the wiring contract: 'gateway' mode needs a command, both
 * modes keep their own capability defaults, and an unusable configuration
 * fails at load time instead of at the first call.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Config, ConfigError, resolveConfig } from '../src/index.js';

const IDENTITY = 'ab'.repeat(32);

test('omitting a DSH request deadline preserves the operation-specific R3 defaults', () => {
  assert.equal(resolveConfig({}).requestTimeoutMs, undefined);
  assert.equal(resolveConfig(Config({})).requestTimeoutMs, undefined);
  assert.equal(resolveConfig(Config({requestTimeoutMs:15_000})).requestTimeoutMs, 15_000);
  assert.equal(resolveConfig({requestTimeoutMs:600_000}).requestTimeoutMs, 600_000);
  for (const requestTimeoutMs of [0, -1, 1.5, 600_001, null])
    assert.throws(() => resolveConfig({requestTimeoutMs}), ConfigError);
});

test('setup uses R3 only', () => {
  const config = resolveConfig({});
  assert.equal(config.transport, 'gateway');
  assert.deepEqual(config.capabilities, ['host_session_v1_r3']);
  assert.equal(config.gatewayCommand, undefined);
  assert.equal(config.replicaPath, undefined);
});

test('gateway mode requires a command and defaults to the Gateway capabilities', () => {
  const config = resolveConfig({ transport: 'gateway', gatewayCommand: 'gateway-bridge' });
  assert.equal(config.transport, 'gateway');
  assert.equal(config.gatewayCommand, 'gateway-bridge');
  assert.deepEqual(config.capabilities, ['host_session_v1_r3']);
  assert.deepEqual(config.gatewayArgs, []);
  assert.throws(
    () => resolveConfig({ transport: 'gateway', gatewayMode: 'owned' }),
    (error: unknown) => error instanceof ConfigError && /gatewayCommand/.test(error.message),
  );
});

test('gateway identity and replica path are validated when present', () => {
  const config = resolveConfig({
    transport: 'gateway',
    gatewayCommand: 'gateway-bridge',
    gatewayArgs: ['--config', 'gateway.json'],
    identity: IDENTITY,
    replicaPath: './replica',
  });
  assert.equal(config.identity, IDENTITY);
  assert.deepEqual(config.gatewayArgs, ['--config', 'gateway.json']);
  assert.equal(config.replicaPath, './replica');
  assert.throws(() => resolveConfig({ identity: IDENTITY.toUpperCase() }), ConfigError);
  assert.throws(() => resolveConfig({ identity: 'short' }), ConfigError);
  assert.throws(() => resolveConfig({ transport: 'other' }), ConfigError);
  assert.throws(() => resolveConfig({ gatewayArgs: 'not-an-array' }), ConfigError);
});
