import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  alias, recentWindow, Rejection, type LocalExchange, type Row,
} from '@rovewire-labs/common/session-exchange';

// observeSession owns the raw events. Request no native projections, and
// only expand a short suffix of the immutable observation on each read.
export async function recentDsh<T>(x: LocalExchange, events: readonly T[], project: (event:T)=>Row[],
    directory: string, identity: string, check: ()=>void) {
  const length = events.length;
  const scope = alias(identity, x.target, x.route?.view_id);
  const file = join(directory, scope + '.json');
  return recentWindow(x, {
    scope,
    check() {
      check();
      if (events.length !== length) throw new Rejection('stale_cursor');
    },
    async load() {
      try { return JSON.parse(await readFile(file, 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    },
    async save(data) {
      await mkdir(directory, {recursive:true, mode:0o700});
      const temp = file + '.' + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(data), {mode:0o600, flag:'wx'});
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
    },
    async read(cursor) {
      const end = cursor === undefined ? length : Number(cursor);
      if (!Number.isSafeInteger(end) || end < 0 || end > length) throw new Rejection('stale_cursor');
      const start = Math.max(0, end - 32);
      return {records:events.slice(start, end).flatMap(project), ...(start && {next:String(start)})};
    },
  });
}
