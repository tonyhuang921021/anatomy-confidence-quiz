'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const qvision=require('../lib/originalQuestionVision.cjs');
const receipts=require('../data/verifiedOriginalQuestionVisionReceipts.json');
const {PILOT,MODEL,pilotProfile,readPilotImage,buildPilotInput,canonicalDigest,acceptedReceipt,verifiedDraftTail,verifiedPilotFinal}=qvision;
const graph=PILOT['MOEX-104090-6301-Q013'], structure=PILOT['MOEX-096040-2101-Q053'];
const graphCue={readable:true,xAxis:'Lung volume (L)',xLeft:6,xRight:0,gas:'N₂',unit:'%',beforePhase:'III',afterPhase:'IV'};
const structureCue={readable:true,leftLabel:'Estradiol',rightLabel:'Tamoxifen',leftRings:4,rightAromaticRings:3,rightSideAtom:'N'};
test('only exact trusted direct-generation pilot sources and attached bytes qualify',async ()=>{
 for(const [id,p] of Object.entries(PILOT)){
  const q={id,sourceType:'MOEX_PAST_EXAM',stemImage:p.path,answer:p.answer};
  assert.equal(pilotProfile(q,MODEL),p);
  for(const c of [{...q,id:'another'}, {...q,sourceType:'CUSTOM'}, {...q,stemImage:'/mismatch.png'}, {...q,answer:'D'}, {...q,optionImages:{A:p.path}}])assert.equal(pilotProfile(c,MODEL),null);
  assert.equal(pilotProfile(q,'gpt-6.1-sol'),null);
  const uri=await readPilotImage(p);
  assert.ok(uri.startsWith(`data:${p.mime};base64,`));
  assert.equal(await readPilotImage({...p,sha:'0'.repeat(64)}),null);
  assert.equal(await readPilotImage(p,'/does-not-exist'),null);
 }
});
test('exact canonical payload receipt is bound to model, prompt, image bytes and detail',async ()=>{
 assert.deepEqual(Object.values(receipts).sort((a,b)=>a-b),[2926,3151,3589,3814]);
 const req=buildPilotInput(MODEL,'Isolated test question',graph,await readPilotImage(graph));
 const key=canonicalDigest(req);
 assert.equal(acceptedReceipt(req,receipts),false);
 assert.equal(acceptedReceipt(req,{[key]:16000}),true);
 assert.equal(acceptedReceipt(req,{[key]:16001}),false);
 for(const mutator of [
  obj=>obj.model='gpt-6.1-sol',
  obj=>obj.input[0].content[0].text+=' alternate prompt',
  obj=>obj.input[0].content[1].detail='low',
  obj=>obj.input[0].content[1].image_url+='X'
 ]) {
  const copy=structuredClone(req);mutator(copy);assert.equal(acceptedReceipt(copy,{[key]:3000}),false);
 }
});
test('diagram streaming and final fail closed against illegible, missing or contradictory evidence',()=>{
const valid=(e,explanation)=>JSON.stringify({sourceImageEvidence:e,explanation,optionAnalysis:{A:'A',B:'B',C:'C',D:'D'},memoryTip:''});
const graphText='圖中肺容積由左 6 L 向右 0 L 減少；第 III 期與 IV 期交界。';
const structText='左圖 4 個融合環；右圖 3 個芳香環，且側鏈標有 N。';
for(const [p,ev,text,wrong] of [[graph,graphCue,graphText,{xRight:5}],[structure,structureCue,structText,{leftRings:5}]]){
 const raw=valid(ev,text);
 assert.equal(verifiedDraftTail(raw.slice(0,24),p),'');
 assert.ok(verifiedDraftTail(raw,p).startsWith('{"explanation"'));
 assert.equal(verifiedPilotFinal(raw,p),true);
 for(const e of [{...ev,...wrong},{...ev,readable:false},null]){
  assert.equal(verifiedDraftTail(valid(e,text),p),'');
  assert.equal(verifiedPilotFinal(valid(e,text),p),false);
 }
 assert.equal(verifiedPilotFinal(valid(ev,'未引用圖中線索'),p),false);
 assert.equal(verifiedPilotFinal(valid(ev,text).slice(0,-4),p),false);
 assert.equal(verifiedPilotFinal(JSON.stringify({explanation:text,sourceImageEvidence:ev}),p),false);
}
});
