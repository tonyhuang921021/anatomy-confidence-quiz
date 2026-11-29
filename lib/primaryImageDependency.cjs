'use strict';
const {createHash}=require('node:crypto');
const sha=value=>createHash('sha256').update(value).digest('hex');
// These exact official crops were visually verified as complete text, without figures or visual choices.
// Match the trusted transcription and original crop identity. Never use client/OCR hints.
const textOnlyOfficialCrops=new Map([
 ['MOEX-C217-094042-S5001-STAGE1-Q020',{
  crop:'/question-media/moex-94-1-stage1-med2/MOEX-C217-094042-S5001-STAGE1-Q020.webp',
  url:'https://wwwq.moex.gov.tw/exam/wHandExamQandA_File.ashx?t=Q&code=094042&c=217&s=5001&q=1',
  stem:'a7b6bbbb3ff1a2ef13d06db8e999251cb502e2213645f6bbcef30288a98f12df',
  options:'2a28a3aea381135b454e9b72bdd0ba87bbadb6b6df0320269bfae86f9f312af0',
  answer:'A'
 }],
 ['MOEX-C117-092074-S5001-STAGE1-Q051',{
  crop:'/question-media/moex-92-1-stage1-med2/MOEX-C117-092074-S5001-STAGE1-Q051.webp',
  url:'https://wwwq.moex.gov.tw/exam/wHandExamQandA_File.ashx?t=Q&code=092074&c=117&s=5001&q=1',
  stem:'48e761433a964bdb48160a03622f41eb63940659b3ecad017dc5978116fa9902',
  options:'8d85ef4043ff29a1908cd188c2d57c7018de1fc8cf19b1a7c270fb0dfa402aef',
  answer:'D'
 }]
]);
function hasUnresolvedPrimaryImage(q){
 if(Object.values(q.optionImages??{}).some(Boolean))return true;
 if(!q.stemImage)return false;
 const snapshot=textOnlyOfficialCrops.get(q.id);
 return !(snapshot &&
  q.sourceType==='MOEX_PAST_EXAM' &&
  q.stemImage===snapshot.crop && q.officialSource?.image===snapshot.crop &&
  q.officialSource?.questionUrl===snapshot.url &&
  sha(q.stem)===snapshot.stem &&
  sha(JSON.stringify(q.options))===snapshot.options &&
  q.answer===snapshot.answer && q.answerCreditType==='standard' &&
  q.acceptedAnswers?.length===1 && q.acceptedAnswers[0]===snapshot.answer);
}
module.exports={hasUnresolvedPrimaryImage};
