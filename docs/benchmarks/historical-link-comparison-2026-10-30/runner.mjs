import fs from 'node:fs';import path from 'node:path';import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {sieveCommandOutput} from './sieve-snapshot.mjs';
const NODE='/Users/hmannai/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node';
if(process.version!=='v24.22.1'||fs.realpathSync(process.execPath)!==fs.realpathSync(NODE))throw Error('Use pinned Node24');
const root=process.cwd(),dir=path.join(root,'.pilot');fs.mkdirSync(dir,{recursive:true});
const [action,mode,...args]=process.argv.slice(2);
const audit=record=>fs.appendFileSync(path.join(dir,'audit.jsonl'),JSON.stringify(record)+'\n');
const suite=['serviceRequestNotifications.test.js','serviceRequestRules.test.js'].map(f=>'__tests__/services/'+f);
const walk=folder=>fs.readdirSync(path.join(root,folder),{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(`${folder}/${e.name}`):[`${folder}/${e.name}`]).filter(f=>/\.(m?js)$/.test(f)).sort();
function discover(){
 const start=performance.now();const terms=[...new Set((fs.readFileSync(path.join(root,'TASK.md'),'utf8').toLowerCase().match(/[a-z]{4,}/g)||[]))].filter(t=>!['that','this','with','when','must','should','only','same','after','from','before','also','both','have','does','without','rather'].includes(t));
 const contents=new Map([...walk('src'),...walk('__tests__')].map(f=>[f,fs.readFileSync(path.join(root,f),'utf8')]));
 const rank=[...contents].map(([file,s])=>({file,score:terms.reduce((n,t)=>n+(s.toLowerCase().includes(t)?1:0)+(file.toLowerCase().includes(t)?3:0),0)})).sort((a,b)=>b.score-a.score||a.file.localeCompare(b.file));
 let budget=7000;const snippets=[];
 for(const {file} of rank.slice(0,5)){
  const lines=contents.get(file).split('\n');const scored=lines.map((l,i)=>({i,score:terms.reduce((n,t)=>n+(l.toLowerCase().includes(t)?1:0),0)})).sort((a,b)=>b.score-a.score||a.i-b.i);
  const selected=new Set();for(const {i} of scored.slice(0,2))for(let j=Math.max(0,i-4);j<Math.min(lines.length,i+12);j++)selected.add(j);
  const text=[...selected].sort((a,b)=>a-b).map(i=>`${i+1}: ${lines[i]}`).join('\n');const excerpt=text.slice(0,Math.min(1800,budget));budget-=excerpt.length;
  snippets.push({file,excerpt,truncated:excerpt.length<text.length});
 }
 const result={note:'Lexical excerpts from the public issue, not an oracle. Follow imports/read more if needed.',ranked:rank.slice(0,8),snippets};
 audit({action:'context',scannedFiles:contents.size,scannedBytes:[...contents.values()].reduce((n,s)=>n+Buffer.byteLength(s),0),returnedBytes:Buffer.byteLength(JSON.stringify(result)),elapsedMs:performance.now()-start,files:snippets.map(s=>s.file)});return result;
}
if(action==='check'){
 if(!['normal','summary','guided'].includes(mode))throw Error('Invalid mode');const tests=args.length?args:suite;if(tests.some(f=>!suite.includes(f)))throw Error('Use one of the isolated offline suites');
 const run=fs.readdirSync(dir).filter(f=>/^\d+\.raw\.txt$/.test(f)).length+1;
 const result=spawnSync(NODE,['--experimental-vm-modules','node_modules/jest/bin/jest.js','--runInBand','--no-cache','--runTestsByPath',...tests],{cwd:root,encoding:'utf8',maxBuffer:8*1024*1024,timeout:45000,env:{PATH:path.dirname(NODE)+':/usr/bin:/bin',HOME:root,NODE_ENV:'test'}});
 const raw=(result.stdout||'')+(result.stderr||'');fs.writeFileSync(path.join(dir,`${run}.raw.txt`),raw);
 const summary=sieveCommandOutput(raw,'test',result.status===0?'passed':'failed').compactOutput;
 let context;
 if(mode==='guided' && run===1) {
  const file=path.join(dir,`${run}.raw.txt`);
  const selector=spawnSync(NODE,[path.join(path.dirname(fileURLToPath(import.meta.url)),'selector-snapshot.mjs'),root,file],{encoding:'utf8',timeout:30000});
  if(selector.status!==0)throw Error('Selector failed: '+selector.stderr);
  context=JSON.parse(selector.stdout); audit({action:'context',scannedBytes:context.scannedBytes,elapsedMs:context.elapsedMs,returnedBytes:Buffer.byteLength(selector.stdout),files:context.snippets.map(s=>s.file)});
 }
 const response=mode==='normal'?raw:JSON.stringify({status:result.status===0?'passed':'failed',summary,...(context?{context}:{}),getLog:`${NODE} ${fileURLToPath(import.meta.url)} get-log ${run} 0 100`},null,2)+'\n';
 fs.writeFileSync(path.join(dir,`${run}.rendered.txt`),response);audit({action,mode,run,tests,fullSelectedSuite:tests.length===suite.length&&suite.every(f=>tests.includes(f)),exitCode:result.status,runtime:process.version,rawBytes:Buffer.byteLength(raw),returnedBytes:Buffer.byteLength(response),error:result.error?.message});process.stdout.write(response);process.exit(result.status??1);
}else if(action==='get-log'){
 const run=Number(mode),offset=Number(args[0]??0),limit=Math.min(Number(args[1]??100),200);if(![run,offset,limit].every(Number.isSafeInteger)||run<1||offset<0||limit<1)throw Error('Invalid page');
 const lines=fs.readFileSync(path.join(dir,`${run}.raw.txt`),'utf8').split('\n');const text=JSON.stringify({run,log:lines.slice(offset,offset+limit).join('\n'),nextOffset:offset+limit<lines.length?offset+limit:null},null,2)+'\n';if(Buffer.byteLength(text)>65536)throw Error('Reduce page size');audit({action,run,offset,returnedBytes:Buffer.byteLength(text)});process.stdout.write(text);
}else throw Error('check normal|assisted [offline test paths] | get-log run offset limit');
