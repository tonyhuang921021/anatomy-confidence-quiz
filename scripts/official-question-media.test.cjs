const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFile}=require('node:fs/promises');
const path=require('node:path');
const {questionMedia,loadOfficialImages,officialImageInput,officialDraft}=require('../lib/officialQuestionMedia.cjs');
const get=async(url,opts)=>{
 const u=new URL(url);
 assert.equal(u.origin,'https://anatomy-confidence-quiz.vercel.app');
 assert.equal(opts.redirect,'error');
 const bin=await readFile(path.join(__dirname,'../public',u.pathname));
 return new Response(bin,{headers:{'content-type':'image/'+(u.pathname.endsWith('.webp')?'webp':'png')}});
};
test('real official options retain empty A–D and exact label/bytes mapping',async()=>{
 const id='MOEX-109020-1301-Q100';
 const q={sourceType:'MOEX_PAST_EXAM',stem:'下列何者不是 type II 限制酶的辨認序列？',options:{A:'',B:'',C:'',D:''},optionImages:Object.fromEntries([...'ABCD'].map(k=>[k,`/question-media/${id}-${k}.png`]))};
 const p=questionMedia(q);
 assert.equal(p.invalid,false);
 assert.equal(p.necessary,true);
 assert.deepEqual(Object.keys(p.options),[...'ABCD']);
 assert.ok(Object.values(p.options).every(v=>v.trim()));
 const images=await loadOfficialImages(p.slots,get);
 const input=officialImageInput('canonical text',images,p.necessary)[0].content;
 for(const [n,key] of [...'ABCD'].entries()){
   assert.equal(input[n*2+1].text,`官方原圖：選項 ${key}`);
   const expected=await readFile(path.join(__dirname,'../public',q.optionImages[key]));
   assert.ok(Buffer.from(input[n*2+2].image_url.split(',')[1],'base64').equals(expected));
 }
 delete q.optionImages.C;
 assert.equal(questionMedia(q).invalid,true);
});
test('missing explicit figure vs conceptual term and ordinary text',()=>{
 const base={sourceType:'MOEX_PAST_EXAM',options:{A:'甲',B:'乙',C:'丙',D:'丁'}};
 assert.equal(questionMedia({...base,stem:'如下圖所示，哪一個是橫軸？'}).invalid,true);
 assert.equal(questionMedia({...base,stem:'心電圖中各波形代表什麼？'}).invalid,false);
 assert.equal(questionMedia({...base,stem:'讀圖',optionImages:{B:'/question-media/figure.png'},options:{A:'甲'}}).invalid,true);
 assert.equal(questionMedia({...base,sourceType:'AI_GENERATED',stemImage:'/question-media/icon.png',stem:'觀察附圖'}).invalid,true);
});
test('does not fetch absolute URLs, traversal, redirects, wrong type or corrupt bytes',async()=>{
 for(const url of ['https://example.com/f.png','/question-media/../bad.png','/question-media/%2e%2e/bad.png','/question-media/plain.svg']) {
   assert.equal(await loadOfficialImages([{label:'題幹',path:url}],()=>assert.fail('unsafe network')),null);
 }
 const slot=[{label:'題幹',path:'/question-media/case.png'}];
 assert.equal(await loadOfficialImages(slot,()=>new Response('',{status:404})),null);
 assert.equal(await loadOfficialImages(slot,()=>new Response('not-a-png',{headers:{'Content-Type':'image/png'}})),null);
 assert.equal(await loadOfficialImages(slot,()=>new Response('too big',{headers:{'Content-Type':'image/png','Content-Length':9e6}})),null);
});
test('a readable scan is not forced to invent a diagram; required diagrams cannot say scan or unreadable',()=>{
 const wrap=(kind,detail)=>JSON.stringify({sourceImageEvidence:{kind,detail},explanation:'正文',optionAnalysis:{A:'a'}});
 assert.match(officialDraft(wrap('text_only','選項為相同文字'),false),/^\{"explanation"/);
 assert.equal(officialDraft(wrap('text_only','選項為相同文字'),true),'');
 assert.equal(officialDraft(wrap('unreadable','解析看不清楚'),true),'');
 assert.equal(officialDraft(wrap('visual','如圖所示'),true),'');
 assert.match(officialDraft(wrap('visual','橫軸標示 0 和 6 L，曲線由第三期轉入第四期'),true),/^\{"explanation"/);
});
