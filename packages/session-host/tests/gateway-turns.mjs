import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';

// 32 x 32 RGB PNG. MiniMax Code rejects images under eight pixels per side.
// The real Gateway decodes the image before dispatching it.
const png = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAHklEQVR4AWMYBaNgFIyCUTAKRsEoGAWjYBSMAigAAAwgAAH7Inz/AAAAAElFTkSuQmCC';

// A session ID returned before the first message can be process-local.
// Exercise the same idle eviction and restore path used by the desktop.
export async function reopenDraft(session,state,provider) {
  const ops = state.capabilities.operations;
  if (!ops['session.release']?.enabled || !ops['session.resume']?.enabled) return false;
  const before = provider.requests.length;
  const {receipt} = await session('session.release',{},{profile_epoch:state.profile_epoch});
  assert.equal(receipt.evidence.kind,'process_exit');
  const {profile_epoch} = await session('state.read');
  const resumed = await session('session.resume',{},{profile_epoch});
  assert.equal(resumed.receipt.state,'completed');
  assert.equal((await session('state.read')).controls.can_submit,true);
  assert.deepEqual((await session('history.page')).records,[]);
  assert.equal(provider.requests.length,before);
  return true;
}

export async function verifyEmptyCompaction(session,provider) {
  const before = provider.requests.length;
  const {head, profile_epoch} = await session('state.read');
  const {receipt} = await session('context.compact',{},{head,profile_epoch});
  const records = await finish(session,receipt,'completed');
  const state = await session('state.read');
  assert.ok(!state.capabilities.operations['session.rename']?.enabled);
  await session('session.release',{},{profile_epoch:state.profile_epoch});
  await session('session.resume',{},{profile_epoch:state.profile_epoch});
  assert.deepEqual((await session('history.page')).records,records);
  assert.equal(provider.requests.length,before);
}

export async function verifySavedTitle(session,initial,provider) {
  assert.ok(!initial.capabilities.operations['session.rename']?.enabled);
  const state = await session('state.read');
  assert.ok(state.capabilities.operations['session.rename']?.enabled);
  const {records} = await session('history.page');
  const before = provider.requests.length;
  const title = 'RW paired 新标题';
  const renamed = await session('session.rename',{title},{profile_epoch:state.profile_epoch});
  assert.equal(renamed.receipt.state,'completed');
  assert.equal(renamed.title,title);
  assert.equal(provider.requests.length,before);
  assert.deepEqual((await session('history.page')).records,records);
}

export function scriptTurns(read) {
  const started = Promise.withResolvers();
  let action = 'read', imageReceived = false, afterCancelRequests = 0;
  return {
    set phase(value) { action = value; },
    started:started.promise,
    get delivery() { return {imageReceived,afterCancelRequests}; },
    reply(info) {
      if (action === 'read') return read(info);
      if (action === 'hold' && (info.stream || info.toolCount)) {
        started.resolve();
        return {hold:true};
      }
      if (action === 'image' || action === 'again') afterCancelRequests++;
      if (action === 'image') {
        imageReceived ||= !!info.hasImage;
        // Hermes routes the image to a vision request and feeds its
        // description into the main text request within this same turn.
        return imageReceived ? 'RW_IMAGE' : 'RW_MISSING';
      }
      return 'RW_AGAIN';
    },
  };
}

async function send(session, text, image) {
  const {head, profile_epoch} = await session('state.read');
  const content = [{id:'prompt', type:'text', text}];
  if (image) content.push({id:'pixel', type:'image', resource_id:image});
  const {receipt} = await session('message.submit',
    {mode:'start', client_message_id:randomUUID(), content}, {profile_epoch, head});
  assert.equal(receipt.state,'accepted');
  return receipt;
}

async function finish(session, receipt, status) {
  let state = await session('state.read');
  const signal = AbortSignal.timeout(50000);
  while (state.state === 'busy') {
    signal.throwIfAborted();
    assert.equal(state.pending_interactions_summary.blocking,false);
    state = await session('state.wait',{after:state.revision, timeout_ms:10000});
  }
  const {records} = await session('history.page');
  assert.equal(records.at(-1).kind,'turn.changed');
  assert.equal(records.at(-1).payload.turn_id,receipt.turn_id);
  assert.equal(records.at(-1).payload.status,status);
  assert.equal(state.state,'idle');
  return records;
}

async function upload(session, profile_epoch) {
  const pixel = Buffer.from(png,'base64');
  const bytes = String(pixel.length);
  const sha256 = createHash('sha256').update(pixel).digest('hex');
  const match = {profile_epoch};
  const {upload_id, offset} = await session('resource.begin',
    {kind:'image', media_type:'image/png', name:'pixel.png', bytes, sha256}, match);
  assert.equal(offset,'0');
  const written = await session('resource.write', {upload_id, offset, data:png, chunk_sha256:sha256}, match);
  assert.equal(written.next_offset,bytes);
  const ready = await session('resource.finish', {upload_id}, match);
  assert.equal(ready.sha256,sha256);
  assert.equal(ready.bytes,bytes);
  return ready.resource_id;
}

// Cline 3.0.77 resets its Plan/Act selection on load. The adapter must
// expose the resulting selection without executing the stale request.
export async function verifyModeReset(session, provider) {
  const {profile_epoch,mode} = await session('state.read');
  assert.equal(mode.mode_id,'act');
  await session('mode.select',{scope:'session',mode_id:'plan'},
    {profile_epoch,entity_revision:mode.revision});
  assert.equal((await session('state.read')).mode.mode_id,'plan');
  await session('session.release',{},{profile_epoch});
  const prompts = () => provider.requests.filter(row => row.toolCount).length;
  const before = prompts();
  const receipt = await send(session,'Do not send this after the mode changes.');
  const records = await finish(session,receipt,'failed');
  assert.ok(records.some(row => row.kind === 'gap.recorded' && row.payload.code === 'stale_revision'));
  assert.equal(prompts(),before);
  assert.equal((await session('state.read')).mode.mode_id,'act');
}

export async function verifyStartedMode(session) {
  const {profile_epoch,mode,capabilities:{operations}} = await session('state.read');
  assert.ok(!operations['mode.select']?.enabled);
  assert.ok(operations['permission.select']?.enabled);
  const {current,items} = await session('mode.list');
  assert.equal(current.mode_id,'act');
  assert.ok(items.length && items.every(item => !item.selectable));
  await assert.rejects(session('mode.select',{scope:'session',mode_id:'plan'},
    {profile_epoch,entity_revision:mode.revision}), {code:'unsupported_capability'});
  assert.equal((await session('state.read')).mode.mode_id,'act');
  const presets = await session('permission.list');
  const other = presets.items.find(item => item.selectable && item.id !== presets.current.preset_id);
  assert.ok(other);
  for (const preset_id of [other.id, presets.current.preset_id]) {
    const live = await session('state.read');
    const result = await session('permission.select',{scope:'session',selection:{preset_id}},
      {profile_epoch:live.profile_epoch,entity_revision:live.permissions.revision});
    assert.equal(result.current.preset_id,preset_id);
    assert.equal((await session('state.read')).permissions.preset_id,preset_id);
  }
}

export async function exerciseTurns(session, script) {
  const before = await session('state.read');
  const {operations, content} = before.capabilities;
  const result = {};
  if (operations['attempt.cancel']?.enabled) {
    script.phase = 'hold';
    const {attempt_id, turn_id} = await send(session,'Wait until interrupted.');
    await Promise.race([script.started, once(AbortSignal.timeout(40000), 'abort')
      .then(() => assert.fail('No model request received for cancellation'))]);
    const active = await session('state.read');
    assert.equal(active.controls.can_cancel,true);
    assert.equal(active.controls.active_attempt_id,attempt_id);
    const match = {profile_epoch:active.profile_epoch, attempt_id, turn_id};
    const stopped = await session('attempt.cancel', {attempt_id}, match);
    assert.equal(stopped.receipt.state,'accepted');
    await finish(session,{turn_id},'interrupted');
    result.cancel = true;
  }
  if (operations['session.release']?.enabled && operations['session.resume']?.enabled) {
    const {profile_epoch} = await session('state.read');
    const {receipt} = await session('session.release', {}, {profile_epoch});
    assert.equal(receipt.evidence.kind,'process_exit');
    const resumed = await session('session.resume', {}, {profile_epoch});
    assert.equal(resumed.receipt.state,'completed');
    result.reopened = true;
  }
  const image = content.includes('image') && await upload(session, (await session('state.read')).profile_epoch);
  script.phase = image ? 'image' : 'again';
  const now = await send(session,'Reply to the resumed conversation.',image);
  const records = await finish(session,now,'completed');
  const assistant = records.findLast(row => row.payload.role === 'assistant');
  assert.ok(script.delivery.afterCancelRequests, 'The resumed turn did not reach the local provider');
  if (image) assert.ok(script.delivery.imageReceived, 'The local provider did not receive an image');
  assert.ok(assistant?.payload.blocks.some(block => block.text?.includes(image ? 'RW_IMAGE' : 'RW_AGAIN')),
    'The resumed turn did not record the expected assistant text');
  result.afterCancel = true;
  if (image) result.image = true;
  return result;
}

export async function forkConversation(session, target, call) {
  const {profile_epoch} = await session('state.read');
  const fork = await session('session.fork_latest', {}, {profile_epoch});
  assert.notEqual(fork.session_id,target.session_id);
  assert.equal(fork.parent_session_id,target.session_id);
  const child = {binding_id:fork.binding_id,session_id:fork.session_id};
  const {records} = await call('history.page',child);
  assert.ok(records.some(row => row.payload.role === 'assistant' &&
    row.payload.blocks.some(block => block.text?.includes('RW_OK'))), 'Fork lost the prior answer');
  const state = await call('state.read',child);
  if (state.controls.can_release)
    await call('session.release',child,{}, {profile_epoch:state.profile_epoch});
  return records.filter(row => row.payload.role).length;
}
