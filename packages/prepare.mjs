import {mkdirSync, readdirSync, copyFileSync,readFileSync,writeFileSync} from 'node:fs';
if (process.argv.includes('--cli')) {
  mkdirSync('src', { recursive: true });
  const shared = new URL('./cli-host/', import.meta.url);
  for (const file of readdirSync(shared).filter(file => file.endsWith('.ts'))) {
    copyFileSync(new URL(file, shared), 'src/' + file);
  }
}
for(const file of ['session-exchange','manifest','live-window']){
  copyFileSync(new URL('./'+file+'.ts',import.meta.url),'src/'+file+'.ts');
}
const json=file=>JSON.stringify(JSON.parse(readFileSync(new URL(file+'.json',import.meta.url),'utf8')));
writeFileSync('src/contract-data.ts',[
  ['registry','operations'],['requests','host-session-r3-request.schema'],['responses','host-session-r3-response.schema']
].map(([name,file])=>'export const '+name+' = JSON.parse('+JSON.stringify(json(file))+');').join('\n'));
