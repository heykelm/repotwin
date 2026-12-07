// Experimental failure-guided selector. Read only public diagnostics and source.
// Usage: node select-context.mjs REPOSITORY_ROOT JEST_OUTPUT
import fs from 'node:fs';
import path from 'node:path';
const [givenRoot,logPath]=process.argv.slice(2);
if(!givenRoot||!logPath)throw Error('Usage: select-context.mjs ROOT JEST_OUTPUT');
const started=performance.now(),root=fs.realpathSync(givenRoot),log=fs.readFileSync(logPath,'utf8');
const isAllowed=rel=>/^(src|__tests__)\/[A-Za-z0-9_./-]+\.(?:m?js)$/.test(rel)&&!rel.split('/').includes('..');
function safeRead(rel){
 if(!isAllowed(rel))return null;
 try{const real=fs.realpathSync(path.join(root,rel));if(!real.startsWith(root+path.sep)||!fs.statSync(real).isFile())return null;return fs.readFileSync(real,'utf8');}catch{return null;}
}
const failures=[...log.matchAll(/^\s*FAIL\s+((?:__tests__|src)\/[A-Za-z0-9_./-]+\.m?js)\s*$/gm)].map(m=>m[1]);
const uniqueFailures=[...new Set(failures)].slice(0,3);
let candidates=[];const symbols=new Set(),assertionFields=new Set();
function add(file,reason,line=0){const existing=candidates.find(c=>c.file===file);if(existing){if(line&&!existing.line){existing.line=line;existing.reason+=' + '+reason;}return;}if(safeRead(file)!==null)candidates.push({file,reason,line});}
// Stack locations are evidence, not necessarily root causes. Avoid unrelated logs.
const stack=[...log.matchAll(/\bat\s+([^\s(]+)\s+\((src\/[A-Za-z0-9_./-]+\.m?js):(\d+):\d+\)/g)].map(m=>({symbol:m[1],file:m[2],line:Number(m[3])}));
for(const fail of uniqueFailures){
 const src=safeRead(fail);if(src===null)continue;add(fail,'failing test');
 const escaped=fail.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
 const frames=[...log.matchAll(new RegExp('\\bat\\s+[^\\n]*?\\('+escaped+':(\\d+):\\d+\\)','g'))];
 if(frames.length){
  const line=Number(frames.at(-1)[1]);add(fail,'test stack location',line);
  const assertion=src.split('\n')[line-1]||'';
  for(const field of assertion.matchAll(/\.([A-Za-z_$][\w$]{3,})/g))if(!/^(?:toBe|toEqual|toMatchObject|toHaveBeenCalledWith|resolves|rejects)$/.test(field[1]))assertionFields.add(field[1]);
 }
 for(const m of src.matchAll(/\b(?:import\s+(?:[^;\n]*?\s+from\s*)?|import\s*\(\s*)['"](\.[^'"]+)['"]/g)){
  let rel=path.posix.normalize(path.posix.join(path.posix.dirname(fail),m[1]));
  if(!/\.[a-z]+$/.test(rel))rel+='.js';
  if(rel.startsWith('src/'))add(rel,'direct import from failing test');
 }
 for(const m of src.matchAll(/\b(?:const|let)\s*\{\s*([^}]+)\s*\}\s*=\s*await\s+import\s*\(/g))for(const s of m[1].split(',')){const name=s.trim().split(/\s+as\s+/)[0];if(/^[A-Za-z_$][\w$]{3,}$/.test(name))symbols.add(name);}
 for(const m of src.matchAll(/\bimport\s*\{\s*([^}]+)\s*\}\s*from\s*['"]\./g))for(const s of m[1].split(',')){const name=s.trim().split(/\s+as\s+/)[0];if(/^[A-Za-z_$][\w$]{3,}$/.test(name))symbols.add(name);}
}
// The combined Jest output can contain logs from passing suites. Only treat a
// stack frame as relevant when it refers to a symbol imported by the failing
// test, or when that test provided no usable symbols at all.
for(const s of stack){
 if(symbols.size && !symbols.has(s.symbol))continue;
 if(!s.symbol.includes('.'))symbols.add(s.symbol);
 add(s.file,'source location in diagnostic',s.line);
}
// Prefer a distinctive asserted property when the imported source references
// it. A generic Jest method is deliberately excluded above.
for(const c of candidates.filter(c=>c.reason.startsWith('direct import'))){
 const lines=safeRead(c.file).split('\n');
 for(const field of [...assertionFields].reverse()){const i=lines.findIndex(l=>new RegExp('\\b'+field+'\\b').test(l));if(i>=0){c.line=i+1;c.reason+=' + asserted property';break;}}
}
// Locate actual callers of imported symbols across source, bounded by candidate limit.
let sourceCount=0,scannedBytes=0;
function walk(folder){return fs.readdirSync(path.join(root,folder),{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(`${folder}/${e.name}`):[`${folder}/${e.name}`]).sort();}
if(symbols.size)for(const file of walk('src')){
 if(!isAllowed(file))continue;const content=safeRead(file);if(content===null)continue;sourceCount++;scannedBytes+=Buffer.byteLength(content);
 const lines=content.split('\n');const match=lines.findIndex(l=>[...symbols].some(s=>new RegExp('\\b'+s+'\\s*\\(').test(l)&&!/^\s*(?:import|export\s+(?:async\s+)?function)\b/.test(l)));
 if(match>=0&&!candidates.some(c=>c.file===file))add(file,'caller/reference of test symbol',match+1);
}
const result=[];let remaining=3500;
for(const c of candidates.slice(0,5)){
 const content=safeRead(c.file),lines=content.split('\n');let center=c.line?c.line-1:0;
 if(!c.line){const found=lines.findIndex(l=>[...symbols].some(s=>l.includes(s)));if(found>=0)center=found;}
 const from=Math.max(0,center-5),to=Math.min(lines.length,center+13);
 const raw=lines.slice(from,to).map((line,i)=>`${from+i+1}: ${line}`).join('\n');
 // Strings are truncated on a codepoint boundary; budget limits UTF-8 bytes, not model tokens.
 let text='';for(const ch of raw){if(Buffer.byteLength(text+ch)>Math.min(1000,remaining))break;text+=ch;}
 remaining-=Buffer.byteLength(text);if(text)result.push({...c,fromLine:from+1,excerpt:text,truncated:text.length<raw.length});
 if(remaining<=0)break;
}
const out={note:'Experimental candidates, not a verified root cause; inspect more if needed.',failureTests:uniqueFailures,symbols:[...symbols],snippets:result,scannedSourceFiles:sourceCount,scannedBytes,elapsedMs:Math.round((performance.now()-started)*100)/100};
console.log(JSON.stringify(out,null,2));
