// Experimental local adapter; NOT the native RepoTwin MCP workflow.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {sieveCommandOutput} from './sieve-snapshot.mjs';
const NODE='/Users/hmannai/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node';
if(process.version!=='v24.22.1'||fs.realpathSync(process.execPath)!==fs.realpathSync(NODE)) throw Error('Use pinned Node24');
const root=process.cwd(), dir=path.join(root,'.pilot');
fs.mkdirSync(dir,{recursive:true});
const [action,mode,...args]=process.argv.slice(2);
const audit=record=>fs.appendFileSync(path.join(dir,'audit.jsonl'),JSON.stringify(record)+'\n');
const files=folder=>fs.readdirSync(path.join(root,folder),{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(`${folder}/${e.name}`):[`${folder}/${e.name}`]).sort();
const emit=(value,record)=>{const text=typeof value==='string'?value:JSON.stringify(value,null,2)+'\n';audit({...record,returnedBytes:Buffer.byteLength(text)});process.stdout.write(text);return text;};
if(action==='discover') {
 const start=performance.now();
 // Public task text only, fixed tokenizer/ranking; no oracle/bug metadata.
 const query=fs.readFileSync(path.join(root,'TASK.md'),'utf8');
 const stop=new Set(['the','and','must','with','this','that','from','each','when','only','into','have','will']);
 const terms=[...new Set((query.toLowerCase().match(/[a-z]{3,}/g)||[]).filter(t=>!stop.has(t)))];
 const all=[...files('src'),...files('test')];
 const contents=new Map(all.map(f=>[f,fs.readFileSync(path.join(root,f),'utf8')]));
 const ranked=all.map(file=>({file,score:terms.reduce((n,t)=>n+(contents.get(file).toLowerCase().includes(t)?1:0)+(file.toLowerCase().includes(t)?2:0),0)})).sort((a,b)=>b.score-a.score||a.file.localeCompare(b.file));
 const chosen=ranked.filter(r=>r.score>0).slice(0,3).map(r=>r.file);
 for(const f of [...chosen]) for(const match of contents.get(f).matchAll(/from\s+['"]([^'"]+)['"]/g)) {
  const next=path.posix.normalize(path.posix.join(path.posix.dirname(f),match[1]));
  if(contents.has(next)&&!chosen.includes(next)&&chosen.length<5) chosen.push(next);
 }
 let budget=6000;
 const snippets=chosen.map(file=>{const original=contents.get(file),text=original.slice(0,budget);budget-=text.length;return {file,text,truncated:text.length<original.length};}).filter(s=>s.text);
 emit({ranked:ranked.slice(0,8),snippets,note:'Lexical candidates, not guaranteed relevant. Inspect further as needed; choose targeted tests yourself.'},{action,files:snippets.map(s=>s.file),elapsedMs:performance.now()-start,scannedBytes:[...contents.values()].reduce((n,s)=>n+Buffer.byteLength(s),0)});
} else if(action==='check') {
 if(!['normal','assisted'].includes(mode))throw Error('Unknown mode');
 const available=files('test').filter(f=>f.endsWith('.test.mjs'));
 const selected=args.length?args:available;
 if(selected.some(f=>!available.includes(f)))throw Error('Select test files from test/');
 const run=fs.readdirSync(dir).filter(f=>/^\d+\.raw\.txt$/.test(f)).length+1;
 const p=spawnSync(NODE,['--test','--test-reporter=spec',...selected],{cwd:root,encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024,env:{...process.env,NO_COLOR:'1'}});
 const raw=(p.stdout||'')+(p.stderr||'');fs.writeFileSync(path.join(dir,`${run}.raw.txt`),raw);
 const result=mode==='normal'?raw:{run,status:p.status===0?'passed':'failed',summary:sieveCommandOutput(raw,'test',p.status===0?'passed':'failed').compactOutput,getLog:`${NODE} ${fileURLToPath(import.meta.url)} get-log ${run} 0 80`};
 const rendered=emit(result,{action,mode,run,selected,fullSuite:selected.length===available.length&&available.every(f=>selected.includes(f)),runtime:process.version,exitCode:p.status,rawBytes:Buffer.byteLength(raw),error:p.error?.message});
 fs.writeFileSync(path.join(dir,`${run}.rendered.txt`),rendered);process.exit(p.status??1);
} else if(action==='get-log') {
 const run=Number(mode),offset=Number(args[0]??0),limit=Math.min(Number(args[1]??80),200);
 if(![run,offset,limit].every(Number.isSafeInteger)||run<1||offset<0||limit<1)throw Error('Invalid page');
 const lines=fs.readFileSync(path.join(dir,`${run}.raw.txt`),'utf8').split('\n'),page=lines.slice(offset,offset+limit).join('\n');
 if(Buffer.byteLength(page)>65536)throw Error('Use a smaller page');
 emit({run,log:page,nextOffset:offset+limit<lines.length?offset+limit:null},{action,run,offset,limit});
} else throw Error('Usage: discover | check normal|assisted [test paths] | get-log run offset limit');
