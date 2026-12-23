#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { driverName, runTurn } from './driver.js';
import { Host } from './host.js';
import { qualify, readToken, discoverModels } from './installation.js';
import { serve } from './server.js';
import { Rejection } from '@rovewire-labs/common/session-exchange';

function report(code: string) {
  console.error(JSON.stringify({ code }));
  process.exitCode = 1;
}

try {
  const file = process.argv[2];
  if (!file || !isAbsolute(file) || process.argv.length !== 3) throw new Rejection('invalid_request');
  const info = statSync(file);
  if (!info.isFile() || info.size > 1024 * 1024) throw new Rejection('invalid_request');
  const install = qualify(JSON.parse(readFileSync(file, 'utf8')), driverName);
  const token = readToken(install.token_file);
  install.models = discoverModels(install);
  const host = new Host(install, runTurn);
  if(process.env.ROVEWIRE_IMPORT_HISTORY==='1')await host.discoverHistory();
  const server = serve(host, token, install.port);
  const shutdown = () => { void server.shutdown().catch(() => report('shutdown_failed')); };
  server.once('error', () => { report('gateway_unavailable'); shutdown(); });
  server.once('listening', () => console.log(JSON.stringify({ ready: true, host_ref: install.host, version: install.version })));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  // Windows terminates on SIGTERM without waiting for the writer or its journal.
  if (process.channel) {
    process.once('disconnect', shutdown);
    process.channel.unref();
  }
} catch (error) {
  report(error instanceof Rejection ? error.message : 'invalid_request');
}
