import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';

if (!process.argv.includes('--cli') || !['antigravity', 'claude-code'].includes(basename(process.cwd()))) {
  throw new Error('Run with --cli from a text CLI connector');
}
mkdirSync('src', { recursive: true });
const shared = new URL('./cli-host/', import.meta.url);
for (const file of readdirSync(shared).filter(file => file.endsWith('.ts'))) {
  copyFileSync(new URL(file, shared), 'src/' + file);
}
