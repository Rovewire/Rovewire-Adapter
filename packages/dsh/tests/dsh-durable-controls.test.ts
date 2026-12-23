import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as nextEvent } from 'node:timers/promises';
import type { Row } from '@rovewire-labs/common/session-exchange';
import { client, installedHost, openHost, temporaryRoot } from './support/installed-dsh.js';

test('plan updates reject stale revisions and survive a fresh DSH session store', installedHost, async t => {
  const root = await temporaryRoot(t);
  const sessionId = randomUUID();
  const items = [{ text: 'Verify the report', state: 'pending' }];
  const writer = await openHost(root);
  try {
    const handle = await writer.ctx.agents.create({ sessionId, meta: { cwd: root } });
    try {
      const { readPlan, run } = client(writer.ctx, sessionId, t.signal);
      const { plan_id, revision } = await readPlan();
      const change = { revision, plan: { plan_id, items } };
      const updated = await run('plan.update', change);
      assert.deepEqual(updated.plan, await readPlan());
      await assert.rejects(run('plan.update', change), /stale_revision/);
      assert.equal(await writer.ctx.sessions.flush(handle.agent.session), true);
    } finally {
      await handle.dispose();
    }
  } finally {
    await writer.close();
  }

  const reader = await openHost(root);
  try {
    const handle = await reader.ctx.agents.resume({ resumeSessionId: sessionId });
    try {
      const records = handle.agent.session.snapshotEvents();
      assert.equal(records.filter((event: Row) => event.type === 'todo/write').length, 1);
      assert.deepEqual((await client(reader.ctx, sessionId, t.signal).readPlan()).items, items);
    } finally {
      await handle.dispose();
    }
  } finally {
    await reader.close();
  }
});

test('job cancellation stops the process started by the installed Bash tool', {
  ...installedHost, skip: installedHost.skip || process.platform === 'win32'
}, async t => {
  const root = await temporaryRoot(t);
  const sessionId = randomUUID();
  const { ctx, mount, close } = await openHost(root);
  try {
    await mount('typert-registry');
    await mount('jobs-local');
    await mount('api-job-controller');
    await mount('fs-local', { cwd: root });
    await mount('subprocess-local');
    await mount('bash-local', { cwd: root });
    for (const name of ['shell-env', 'working-directory', 'tool-bash', 'tool-jobs']) await mount(name);
    const handle = await ctx.agents.create({ sessionId, meta: { cwd: root } });
    try {
      const { agent } = handle;
      const { run } = client(ctx, sessionId, t.signal);
      const job = await ctx.tools.get('bash').execute({
        command: 'printf "ready:%s\\n" "$$"; exec tail -f /dev/null',
        description: 'Report the job PID and wait for cancellation',
        run_in_background: true, workdir: root
      }, { ctx, agent, session: agent.session, sessionId, toolCallId: randomUUID(), signal: t.signal });
      assert.equal(job.kind, 'background');

      let output = '';
      const ready = AbortSignal.any([t.signal, AbortSignal.timeout(5000)]);
      while (!output.includes('\n')) {
        for (const chunk of ctx.jobs.read(job.jobId, sessionId).chunks) output += chunk.text;
        if (!output.includes('\n')) await nextEvent(undefined, { signal: ready });
      }
      const started = /^ready:([1-9]\d*)$/.exec(output.trim());
      assert.ok(started, 'expected a PID from the live Bash job');
      const pid = Number(started[1]);
      assert.equal(process.kill(pid, 0), true);
      const { jobs } = await run('job.list', {});
      assert.ok(Array.isArray(jobs) && jobs.length === 1);
      const [listed] = jobs;
      assert.equal(listed.state, 'running');
      assert.notEqual(listed.job_id, job.jobId);
      await assert.rejects(run('job.cancel', { job_id: job.jobId }), /not_found/);
      const cancelled = await run('job.cancel', { job_id: listed.job_id });
      assert.equal(cancelled.outcome, 'requested');
      assert.equal((await ctx.jobs.wait(job.jobId, 5000, sessionId)).status, 'killed');
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      await handle.dispose();
    }
  } finally {
    await close();
  }
});
