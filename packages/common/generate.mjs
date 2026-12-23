import { readFileSync, writeFileSync } from 'node:fs';

const files = {
  registry: 'operations.json',
  requests: 'host-session-r3-request.schema.json',
  responses: 'host-session-r3-response.schema.json',
};
const lines = Object.entries(files).map(([name, file]) => {
  const data = JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
  return 'export const ' + name + ' = JSON.parse(' + JSON.stringify(JSON.stringify(data)) + ');';
});
writeFileSync(new URL('./src/contract-data.ts', import.meta.url), lines.join('\n') + '\n');
