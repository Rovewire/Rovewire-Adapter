import { randomUUID } from 'node:crypto';

export const config = {
  models: [
    { id: 'local/small', label: 'Small' },
    { id: 'remote/lab/large', label: 'Large' },
  ],
  model: 'local/small',
  reasoningOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
  reasoning: 'low',
  permissions: [
    { id: 'ask', label: 'Ask first', description: 'Confirm each edit' },
    { id: 'all', label: 'Full access', description: 'Allow every operation' },
    { id: 'custom:team', label: 'Team rules', description: 'Use the native team rules' },
  ],
  permission: 'ask',
  modes: [{ id: 'plan', label: 'Plan' }, { id: 'build', label: 'Build' }],
  mode: 'plan',
  commands: [{ id: 'review', label: 'Review changes' }],
};

export const failure = code => Object.assign(new Error('private native diagnostic'), { code });

// Native records outlive connections. A test controls each prompt from dispatch
// until an explicit reply, abort or connection loss. No process or clock is involved.
export class FixtureDriver {
  capabilities = { list: true, load: true, resume: true, fork: true, steer: true, images: true };
  initial = structuredClone(config);
  sessions = new Map();
  connections = [];
  opens = [];
  selections = [];
  titles = [];
  prompts = [];
  steers = [];
  started = Promise.withResolvers();

  confirm(kind, id, current) {
    return { ...current, [kind]: id };
  }

  connect = async options => {
    const exit = Promise.withResolvers();
    let session, pending;
    const disconnect = () => {
      pending?.reject(failure('unavailable'));
      exit.resolve();
    };
    const connection = { ...options, disconnect, exited: exit.promise };
    this.connections.push(connection);
    options.signal?.addEventListener('abort', disconnect, { once: true });
    return {
      version: '1.0.0',
      capabilities: { ...this.capabilities },
      exited: exit.promise,
      close: async () => disconnect(),
      list: async ({ cursor } = {}) => {
        const entries = [...this.sessions].map(([id, s]) => ({ id, cwd: s.cwd, title: s.title }));
        const start = Number(cursor ?? 0);
        return { items: entries.slice(start, start + 1),
          ...(start + 1 < entries.length && { next: String(start + 1) }) };
      },
      open: async ({ id, replay, fork, deadlineMs } = {}) => {
        this.opens.push({ id, replay, fork, cwd: options.cwd, ...(deadlineMs != null && {deadlineMs}) });
        if (session) throw failure('session_busy');
        const prior = this.sessions.get(id);
        if (id && !prior) throw failure('not_found');
        session = prior ?? { cwd: options.cwd, title: 'New', config: structuredClone(this.initial), history: [] };
        if (fork) session = structuredClone(session);
        if (!id || fork) id = randomUUID();
        this.sessions.set(id, session);
        return { id, config: structuredClone(session.config), ...(replay && { history: structuredClone(session.history) }) };
      },
      rename: async title => {
        this.titles.push(title);
        session.title = title.trim();
        return session.title;
      },
      select: async (kind, id) => {
        this.selections.push([kind, id]);
        session.config = await this.confirm(kind, id, structuredClone(session.config));
        return structuredClone(session.config);
      },
      steer: async text => { this.steers.push(text); },
      prompt: async ({ text, images, signal, onDispatch, commandId, commandArgs, verifyCompression }) => {
        if (pending) throw failure('session_busy');
        onDispatch?.();
        const completion = Promise.withResolvers();
        pending = completion;
        const cancel = () => completion.resolve({ stopReason: 'cancelled' });
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        session.history.push({ role: 'user', text });
        let answer = '';
        const turn = {
          text, images, signal, connection, commandId, commandArgs, verifyCompression, config: structuredClone(session.config),
          ask: options.request,
          emit: event => {
            if (event.type === 'text') answer += event.text;
            if (event.type === 'config') session.config = structuredClone(event.config);
            options.onEvent(event);
          },
          finish: (stopReason = 'end_turn', replay, compressed) => completion.resolve({ stopReason, replay, compressed }),
          fail: code => completion.reject(failure(code)),
        };
        this.prompts.push(turn);
        this.started.resolve(turn);
        this.started = Promise.withResolvers();
        try {
          const result = await completion.promise;
          if (answer) session.history.push({ role: 'assistant', text: answer });
          return result;
        } finally {
          signal.removeEventListener('abort', cancel);
          pending = undefined;
        }
      },
    };
  };
}
