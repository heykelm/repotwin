// External oracle. Executes selected actual AST function bodies with test doubles.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import ts from '../../../node_modules/typescript/lib/typescript.js';
const root=process.argv[2];
const parse=file=>ts.createSourceFile(file,fs.readFileSync(path.join(root,file),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
const service=parse('src/services/serviceRequestNotifications.js');
const fn=service.statements.find(s=>ts.isFunctionDeclaration(s)&&s.name?.text==='resetServiceRequestInboxUnread');
assert.ok(fn,'Public reset function must remain available');
const source=fn.getText(service).replace(/^export\s+/,'');
let events=[],firebaseCalls=0,fail=false,disabled=false;
const getFirebaseAdmin=async()=>{firebaseCalls++;if(disabled)return null;return {firestore:()=>({collection:name=>({doc:user=>({collection:sub=>({doc:id=>({update:async patch=>{events.push({name,user,sub,id,patch});if(fail)throw Error('missing entry');},set:()=>{throw Error('must not create ghost entries');}})})})})})};};
const context=vm.createContext({getFirebaseAdmin,console:{warn(){}}});
vm.runInContext(source+';globalThis.reset=resetServiceRequestInboxUnread;',context,{timeout:1000});
for(const reader of ['owner','candidate']) {
 events=[];await context.reset(reader,37,'candidate');
 assert.deepEqual(JSON.parse(JSON.stringify(events)),[{name:'user_inboxes',user:reader,sub:'entries',id:'SR-37_candidate',patch:{unread_count:0}}]);
}
for(const args of [[null,37,'candidate'],['owner',null,'candidate'],['owner',37,null]]) {
 events=[];const before=firebaseCalls;await context.reset(...args);assert.equal(events.length,0);assert.equal(firebaseCalls,before);
}
disabled=true;await context.reset('owner',37,'candidate');disabled=false;
fail=true;await context.reset('owner',37,'candidate');fail=false;

const routes=parse('src/routes/serviceRequests.js');let handler;
function visit(node){if(ts.isCallExpression(node)&&node.expression.getText(routes)==='dual'&&node.arguments[1]?.text==='/conversations/:conversationId/read')handler=node.arguments[2];ts.forEachChild(node,visit);}
visit(routes);assert.ok(handler,'Read endpoint must exist');
let reader={},resetCalls=[],dbCalls=[];
class RequestError extends Error{constructor(status,message){super(message);this.status=status;}}
const routeContext=vm.createContext({RequestError,Number,loadRequest:async()=>({id:37}),conversationAccess:async()=>({conversation:{id:9,candidate_user_id:'candidate'},actor:reader}),db:{query:async(...args)=>{dbCalls.push(args);return {rowCount:2};}},resetServiceRequestInboxUnread:async(...args)=>resetCalls.push(args)});
const invoke=vm.runInContext('('+handler.getText(routes)+')',routeContext,{timeout:1000});
const req={params:{id:37,conversationId:9},body:{through_id:11}};
for(const who of [{userId:'owner',requester:true},{userId:'candidate',requester:false}]) {
 reader=who;resetCalls=[];dbCalls=[];const result=await invoke(req,{},who);
 assert.deepEqual(resetCalls,[[who.userId,37,'candidate']]);assert.equal(result.read,true);assert.equal(dbCalls.length,1);
}
reader={userId:null,requester:true};resetCalls=[];await invoke(req,{},reader);assert.equal(resetCalls.length,0);
reader={userId:'admin',admin:true,requester:false};resetCalls=[];dbCalls=[];await assert.rejects(invoke(req,{},reader),e=>e.status===403);assert.equal(resetCalls.length,0);assert.equal(dbCalls.length,0);
await assert.rejects(invoke({...req,body:{through_id:0}},{},reader),e=>e.status===400);
console.log('Independent service and read-route checks passed (12 scenarios).');
