import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, promises as fs, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Journal } from '@rovewire-labs/common/journal';
import { alias } from '@rovewire-labs/common/session-exchange';
import { Host } from '../host.mjs';
import { Inventory } from '../inventory.mjs';
import { config, FixtureDriver } from './fixture-driver.mjs';

const peer = 'a'.repeat(64);
const hostRef = 'opencode:fixture';
const grant = root => ({root, read:[peer], write:[peer], create:[peer]});
const entry = (cwd, id, title = id) => ({cwd, id, title});

function fixture(t) {
  const state = mkdtempSync(join(tmpdir(), 'rw-inventory-'));
  const root = join(state, 'project'), other = join(state, 'other');
  mkdirSync(root);
  mkdirSync(other);
  const install = {agent:'opencode', installationId:randomUUID(), version:'1.0.0',
    host:hostRef, adapterVersion:'0.0.1', state, workspaces:{project:grant(root)}};
  const journal = new Journal(join(state, alias(install.agent, install.installationId) + '.sqlite'));
  const inventory = new Inventory();
  const native = new FixtureDriver();
  native.capabilities.readOnlyReplay = true;
  let host;
  t.after(async () => {
    try {
      if (host) await host.close();
      else journal.close();
    } finally { rmSync(state, {recursive:true, force:true}); }
  });

  async function scan(list, workspaces = install.workspaces, close = async () => {}) {
    await inventory.scan(state, async () => ({capabilities:{list:!!list}, list, close}), workspaces);
    return inventory.reconcile(journal, workspaces);
  }
  function start(workspaces = install.workspaces) {
    journal.close();
    host = new Host({...install, workspaces}, native.connect);
    return host;
  }
  function call(op, body = {}) {
    const bind = op === 'session.bind';
    return host.exchange(peer, {method:'host_exchange', revision:3, request_id:randomUUID(), op,
      target:{host_ref:hostRef, ...(bind && {workspace_id:'project'})}, body,
      ...(bind && {if_match:{profile_epoch:host.capabilities.profile_epoch}})});
  }
  return {state, root, other, journal, inventory, scan, native, start,
    catalog:async () => (await call('catalog.list')).result.sessions,
    bind:(native_handle, mode) => call('session.bind', {native_handle, mode})};
}

function scanDeadline(t) {
  let deadline;
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 40_000);
    deadline = new AbortController();
    return deadline.signal;
  });
  return () => deadline.abort(new DOMException('Scan timed out', 'TimeoutError'));
}

test('the read deadline cannot discard completed pages or release a live driver during shutdown', async t => {
  const r = fixture(t);
  const host = r.start();
  const expire = scanDeadline(t);
  const closing = Promise.withResolvers();
  const remove = t.mock.method(fs, 'rm');
  for (const id of ['first', 'last']) r.native.sessions.set(id, entry(r.root, id));
  host.connect = async options => ({...await r.native.connect(options), close:closing.resolve});
  const listing = host.inventory();
  await closing.promise;
  const [connection] = r.native.connections;
  try {
    expire();
    await assert.rejects(host.update({}), /session_busy/);
    assert.equal(connection.signal.aborted, false);
    assert.equal(host.processCount, 1);
    assert.equal(remove.mock.callCount(), 0);
  } finally {
    connection.disconnect();
    await listing;
  }
  assert.equal(host.processCount, 0);
  assert.equal(remove.mock.callCount(), 1);
  assert.deepEqual((await r.catalog()).map(s => s.title).sort(), ['first', 'last']);
});

test('directory cleanup ignores the read deadline but still honors an explicit abort', async t => {
  const {root, journal, inventory, scan} = fixture(t);
  await scan(() => ({items:[entry(root, 'keep')]}));
  const expire = scanDeadline(t);
  const rm = fs.rm;
  let cancel = false;
  t.mock.method(fs, 'rm', (...args) => {
    if (cancel) inventory.abort();
    else expire();
    return rm(...args);
  });
  await scan(() => ({items:[entry(root, 'seen')], partial:true}));
  const before = [...journal.sessions(root)];
  assert.deepEqual(before.filter(s => !s.inventoryMissing).map(s => s.native).sort(), ['keep', 'seen']);
  cancel = true;
  await assert.rejects(scan(() => ({items:[entry(root, 'stale')]})), /host_unavailable/);
  inventory.reconcile(journal, {project:grant(root)});
  assert.deepEqual([...journal.sessions(root)], before);
});

test('a completed list can retire placeholders only for grants still present at reconciliation', async t => {
  const {root, journal, inventory, scan} = fixture(t);
  await scan(() => ({items:[entry(root, 'keep')]}));
  const [original] = journal.sessions(root);
  const expire = scanDeadline(t);
  const workspaces = {project:grant(root)};
  await scan(() => ({items:[]}), workspaces, () => {
    expire();
    delete workspaces.project;
  });
  inventory.reconcile(journal, {project:grant(root)});
  assert.deepEqual(journal.session(original.id, root), original);
  await scan(() => ({items:[]}), undefined, expire);
  assert.equal(journal.session(original.id, root).inventoryMissing, true);
});

test('a timeout during connection or either page rejects late results without changing the journal', async t => {
  const {state, root, journal, inventory, scan} = fixture(t);
  await scan(() => ({items:[entry(root, 'keep')]}));
  const before = [...journal.sessions(root)];
  const grants = {project:grant(root)};
  const expire = scanDeadline(t);
  for (const [phase, expected] of [['connect', []], ['first', ['first']], ['last', ['first', 'last']]]) {
    const pages = [];
    let signal;
    await assert.rejects(inventory.scan(state, async options => {
      signal = options.signal;
      if (phase === 'connect') expire();
      return {
        capabilities:{list:true}, close() {},
        list({cursor}) {
          const page = cursor ?? 'first';
          pages.push(page);
          if (phase === page) expire();
          return {items:[entry(root, page)], next:cursor ? undefined : 'last'};
        },
      };
    }, grants), /host_unavailable/);
    assert.equal(signal.aborted, true);
    assert.deepEqual(pages, expected);
    inventory.reconcile(journal, grants);
    assert.deepEqual([...journal.sessions(root)], before);
  }
});

test('cleanup preserves the first failure and still reports a failed close after a successful list', async t => {
  const {scan} = fixture(t);
  const expire = scanDeadline(t);
  const remove = t.mock.method(fs, 'rm', async () => { throw new Error('remove failed'); });
  const close = () => { expire(); throw new Error('close failed'); };
  await assert.rejects(scan(() => { throw new Error('list failed'); }, undefined, close), /list failed/);
  await assert.rejects(scan(() => ({items:[]}), undefined, close), /close failed/);
  await assert.rejects(scan(() => ({items:[]})), /remove failed/);
  assert.equal(remove.mock.callCount(), 3);
});

test('a locked inventory directory is retired after the successful list is committed', async t => {
  const {root, scan, journal} = fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const removed = Promise.withResolvers();
  const rm = fs.rm;
  let locked;
  t.mock.method(fs, 'rm', async (dir, options) => {
    if (!locked) {
      locked = dir;
      throw Object.assign(new Error(), {code:'EPERM'});
    }
    try {
      assert.equal(dir, locked);
      await rm(dir, options);
      removed.resolve();
    } catch (error) { removed.reject(error); }
  });
  assert.deepEqual(await scan(() => ({items:[entry(root,'hermes')]})), [{path:root, count:1}]);
  assert.deepEqual([...journal.sessions(root)].map(s => s.native), ['hermes']);
  assert.ok(existsSync(locked));
  t.mock.timers.tick(100);
  await removed.promise;
  assert.equal(existsSync(locked), false);
});

test('deferred cleanup preserves the original error and never removes a replacement directory', async t => {
  const {scan, state} = fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  let path;
  const remove = t.mock.method(fs, 'rm', async dir => {
    path = dir;
    throw Object.assign(new Error(), {code:'EBUSY'});
  });
  await assert.rejects(scan(() => { throw new Error('listing failed'); }), /listing failed/);
  renameSync(path, join(state, 'retained'));
  mkdirSync(path);
  t.mock.timers.tick(100);
  assert.equal(remove.mock.callCount(), 1);
  assert.ok(existsSync(path));
});

test('rediscovery under a new grant keeps the original history and recovered unknown outcome', async t => {
  const r = fixture(t);
  const session = {id:randomUUID(), workspace:'revoked', root:r.root, native:'thread',
    title:'Original', config, sequence:0, active:'unfinished'};
  r.journal.message(session, 'user', 'one admission');
  r.journal.save(session);
  r.native.sessions.set('thread', {cwd:r.root, title:'Native listing', history:[], config});
  // Reopening the journal closes the unfinished turn as unknown.
  const host = r.start({revoked:grant(r.root)});
  assert.equal((await r.catalog())[0].native_handle, session.id);
  await host.update({});
  await host.inventory();
  assert.deepEqual(await r.catalog(), []);
  await host.update({project:grant(r.root)});
  await host.inventory();
  const sessions = await r.catalog();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].native_handle, session.id);
  assert.equal(sessions[0].workspace_id, 'project');
  assert.equal(sessions[0].read_only, true);
  assert.equal((await r.bind(session.id, 'continue')).error.code, 'outcome_unknown');
  const {result:b} = await r.bind(session.id, 'read');
  const history = await host.exchange(peer, {method:'host_exchange', revision:3, request_id:randomUUID(),
    op:'history.page', target:{session_id:b.session_id, binding_id:b.binding_id}, body:{},
    route:{workspace_id:'project', mode:'read', session:b.binding_id, view_id:b.view_id, import:true}});
  assert.equal(history.result.records[0].payload.blocks[0].text, 'one admission');
  assert.equal(history.result.records.at(-1).payload.status, 'unknown');
  assert.equal(r.native.opens.length, 0);
});

test('a native ID in a different root cannot supply a title, handle or transcript', async t => {
  const {root, other, journal, scan} = fixture(t);
  const outside = {id:randomUUID(), workspace:'old', root:other, native:'same',
    title:'Private', sequence:0, uncertain:true};
  journal.message(outside, 'assistant', 'private answer');
  journal.save(outside);
  await scan(() => ({items:[entry(other, 'same', 'Private'), entry(root, 'same', 'Allowed')]}));
  assert.deepEqual([...journal.sessions(other)], [outside]);
  const rows = [...journal.sessions(root)];
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, outside.id);
  assert.equal(rows[0].title, 'Allowed');
  assert.deepEqual(journal.history(rows[0], {}).records, []);
});

test('live grants, alias collisions and competing retired handles never pick a new owner', async t => {
  const {root, other, journal, scan} = fixture(t);
  const link = join(root, '..', 'alias');
  symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  const old = {id:randomUUID(), workspace:'old', root, native:'thread', title:'Saved', sequence:0, uncertain:true};
  journal.save(old);
  const list = () => ({items:[entry(root, 'thread')]});
  for (const grants of [
    {old:grant(root), project:grant(link)},
    {project:grant(root), old:grant(link)},
    {old:grant(other), project:grant(root)},
  ]) {
    await scan(list, grants);
    assert.deepEqual([...journal.sessions(root)], [old]);
    assert.deepEqual([...journal.sessions(link)], []);
  }
  await scan(() => ({items:[entry(link, 'thread', 'Alias'), entry(root, 'thread')]}));
  assert.deepEqual([...journal.sessions(root)], [old]);
  const busy = {...old, id:randomUUID(), native:'busy', active:'running', uncertain:false};
  journal.save(busy);
  await scan(() => ({items:[entry(root, 'busy')]}));
  assert.deepEqual([...journal.sessions(root)], [busy, old]);
  const second = {...old, workspace:'previous', id:randomUUID()};
  journal.save(second);
  await scan(list);
  assert.deepEqual([...journal.sessions(root)], [second, busy, old]);
});

test('a complete list hides only unopened placeholders and a later sighting reuses their handles', async t => {
  const r = fixture(t);
  const record = {cwd:r.root, title:'Before', config, history:[{role:'user', text:'saved'}]};
  r.native.sessions.set('missing', record);
  r.native.sessions.set('loaded', {...record, title:'Loaded'});
  r.native.sessions.set('empty', {...record, title:'Empty but loaded', history:[]});
  const host = r.start();
  await host.inventory();
  const handles = Object.fromEntries((await r.catalog()).map(s => [s.title, s.native_handle]));
  for (const name of ['Loaded', 'Empty but loaded']) assert.ok((await r.bind(handles[name], 'read')).result);
  r.native.sessions.clear();
  const roots = await host.inventory();
  assert.equal(roots.reduce((n, row) => n + row.count, 0), 2);
  assert.deepEqual((await r.catalog()).map(s => s.title).sort(), ['Empty but loaded', 'Loaded']);
  assert.equal((await r.bind(handles.Before, 'read')).error.code, 'not_found');
  assert.equal(r.native.opens.length, 2);
  r.native.sessions.set('missing', {...record, title:'Back'});
  await host.inventory();
  const sessions = await r.catalog();
  assert.equal(sessions.length, 3);
  assert.equal(sessions.find(s => s.title === 'Back').native_handle, handles.Before);
});

test('partial, failed and unsupported listings never retire an unseen placeholder', async t => {
  const {root, journal, inventory, scan} = fixture(t);
  const keep = entry(root, 'keep'), seen = entry(root, 'seen');
  await scan(() => ({items:[keep]}));
  const [original] = journal.sessions(root);
  const retained = () => assert.deepEqual(journal.session(original.id, root), original);
  let page = 0;
  for (const list of [
    undefined,
    () => ({items:[seen], next:'repeated'}),
    () => ({items:[seen], next:String(++page)}),
    () => ({items:Array(4096).fill(seen)}),
    () => ({items:[seen], partial:true}),
    () => ({items:[seen], truncated:true}),
    () => ({items:[seen], complete:false}),
    () => ({items:[seen], hasMore:true}),
    () => ({items:[seen, {id:'broken'}]}),
    () => ({items:[entry(join(root, 'offline'), 'unresolved')]}),
  ]) {
    await scan(list);
    retained();
  }
  assert.equal(page, 32);
  await assert.rejects(scan(({cursor}) => {
    if (cursor) throw new Error('page failed');
    return {items:[seen], next:'more'};
  }), /page failed/);
  await assert.rejects(scan(() => ({items:[]}), undefined, () => { throw new Error('close failed'); }), /close failed/);
  inventory.reconcile(journal, {project:grant(root)});
  retained();
  await scan(({cursor}) => cursor ? {items:[seen]} : {items:[], next:'last'});
  assert.equal(journal.session(original.id, root).inventoryMissing, true);
});

test('a grant change alone never applies negative evidence from an earlier scan', async t => {
  const {state, root, journal, inventory, scan} = fixture(t);
  await scan(() => ({items:[entry(root, 'existing')]}));
  const [original] = journal.sessions(root);
  await scan(() => ({items:[]}), {});
  inventory.reconcile(journal, {project:grant(root)});
  assert.deepEqual(journal.session(original.id, root), original);
  // The project may also be added while a scan is in progress.
  await inventory.scan(state, async () => ({
    capabilities:{list:true}, list:() => ({items:[]}), close:async () => {},
  }), {});
  inventory.reconcile(journal, {project:grant(root)});
  assert.deepEqual(journal.session(original.id, root), original);
});
