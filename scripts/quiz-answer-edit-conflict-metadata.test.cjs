'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const text=fs.readFileSync(path.resolve(__dirname,'../app/api/quiz-session-sync/route.ts'),'utf8');
const file=ts.createSourceFile('route.ts',text,ts.ScriptTarget.Latest,true);
const helper=file.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='answerEditConflictMetadata');
let branch;function walk(n){if(ts.isIfStatement(n)&&n.expression.getText(file)==='error'&&n.thenStatement.getText(file).includes('"ANSWER_EDIT_CONFLICT"'))branch=n;ts.forEachChild(n,walk);}walk(file);
assert.ok(helper&&branch);
const fragment=ts.transpileModule(helper.getText(file)+'\n'+branch.getText(file),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const run=new Function('error','body','s','console','NextResponse','formatError',fragment);
function simulated(error,body={},s={}){
 const calls=[];const original=()=> 'original-client-error';
 const response=run(error,body,s,{warn:(...a)=>calls.push(a)},{json:(payload,init)=>({payload,init})},original);
 assert.deepEqual(response,{payload:{ok:false,code:'ANSWER_EDIT_CONFLICT',message:original()},init:{status:409}});
 return calls;
}
for(const reason of ['QUESTION_MISMATCH','SESSION_DISCARDED','BASELINE_CONFLICT'])
 test(reason,()=>assert.deepEqual(simulated({code:'P0001',message:reason}),[['quiz_answer_edit_conflict',{reason,stage:'session-sync'}]]));
test('logs only allowlisted fields, even if error/body/row contains private data',()=>{
 const sensitive='never-emit-raw-error-uid-or-answer';
 for(const error of [{code:'P0001',message:sensitive,details:sensitive,hint:sensitive},{code:'other',message:'BASELINE_CONFLICT'},{}]) {
  const hits=simulated(error,{activeCheckpoint:true,input:sensitive},{id:sensitive,completedAt:sensitive});
  assert.deepEqual(hits,[['quiz_answer_edit_conflict',{reason:'other',stage:'active-checkpoint'}]]);
  assert.ok(!JSON.stringify(hits).includes(sensitive));
 }
});
test('reports payload semantics, not user action',()=>{
 assert.deepEqual(simulated({code:'P0001',message:'QUESTION_MISMATCH'},{activeCheckpoint:false},{completedAt:'2026-11-29T00:00:00Z'}),[['quiz_answer_edit_conflict',{reason:'QUESTION_MISMATCH',stage:'completion-payload'}]]);
});
