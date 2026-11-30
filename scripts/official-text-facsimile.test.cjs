const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),{createHash}=require('node:crypto'),path=require('node:path');
const {questionMedia}=require('../lib/officialQuestionMedia.cjs');
const root=path.resolve(__dirname,'..'), sha=x=>createHash('sha256').update(x).digest('hex');
const load=(n,id)=>require('../data/sources/'+n+'_questions.json').questions.find(q=>q.id===id);
const q54=load('moex_92_2_stage1_med2','MOEX-C217-092150-S5001-STAGE1-Q054');
const source=(q,p)=>({...q,officialSource:{...q.officialSource,...p}});
for(const [file,id] of [['moex_92_2_stage1_med2',q54.id],['moex_92_1_stage1_med2','MOEX-C117-092074-S5001-STAGE1-Q051'],['moex_94_1_stage1_med2','MOEX-C477-094050-S5001-STAGE1-Q020']]){
 test('proof from official bytes '+file,()=>{
  const q=load(file,id)??require('../data/sources/'+file+'_questions.json').questions.find(r=>r.id.endsWith('Q020'));
  const mark=q.officialSource.explanationInput;
  assert.equal(sha(fs.readFileSync(root+'/public'+mark.path)),mark.assetSha256);
  assert.deepEqual(questionMedia({...q,id:'not-a-question-specific-rule'}).slots,[]);
  assert.equal(questionMedia(q).invalid,false);
 });
}
test('unknown, wrong path, altered choices, incomplete text and explicit image cue do not skip a crop',()=>{
 for(const q of [source(q54,{explanationInput:undefined}),source(q54,{image:'/question-media/replacement.png'}),{...q54,options:{...q54.options,B:'changed'}},{...q54,options:{...q54.options,B:''}},{...q54,stem:q54.stem+' 如下圖所示'}]){
  assert.equal(questionMedia(q).slots.length,1);
 }
});
test('official option assets continue to attach in option order even where a certified stem is also present',()=>{
 const q={...q54,stemImage:q54.officialSource.image,optionImages:{B:'/question-media/official-B.png',A:'/question-media/official-A.png'}};
 assert.deepEqual(questionMedia(q).slots.map(x=>x.label),['選項 A','選項 B']);
 assert.equal(questionMedia(q).necessary,true);
});
test('the complete audited facsimile cohort matches source bytes and resolves as text only',()=>{
 const list=require('../data/auditedTeachingSnapshots.json').entries, sources=fs.readdirSync(root+'/data/sources').filter(n=>/^moex_90.*_questions\.json$/.test(n)),questions=new Map();
 for(const f of sources)for(const q of require(root+'/data/sources/'+f).questions)questions.set(q.id,q);
 assert.equal(list.length,220);
 for(const row of list){
  const issue=questions.get(row.id);assert.ok(issue,row.id);
  assert.equal(sha(fs.readFileSync(root+'/public'+row.displayImage)),row.displayImageSha256);
  assert.equal(questionMedia(issue).slots.length,0,row.id);
 }
});
