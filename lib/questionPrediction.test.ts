import assert from "node:assert/strict";
import test from "node:test";
import { buildWrongPredictionOrder, scoreWrongPredictionCandidates, type QuestionDifficultyEvidence } from "./questionPrediction";
import { createQuestionOrder } from "./quizAnalysis";
import type { Attempt, Question, QuizSettings } from "../types/quiz";
const now=Date.parse("2026-12-31T03:00:00Z");
const DAY=86400000;
function q(id:string, tag="A", sourceYear=2024):Question {
  return {id,subject:"解剖學",chapter:"測試",section:tag,primaryTag:tag,stem:id,
    options:{A:"A",B:"B",C:"C",D:"D"},answer:"A",explanation:"答",testedConcept:tag,sourceType:"MOEX_PAST_EXAM",sourceYear};
}
function a(questionId:string,isCorrect:boolean,confidence:Attempt["confidence"]=4,t=now-DAY):Attempt {
  return {questionId,isCorrect,confidence,selectedAnswer:isCorrect?"A":"B",correctAnswer:"A",answeredAt:new Date(t).toISOString()};
}
const options={now,random:()=>0.99};
const scores=(qs:Question[],attempts:Attempt[],difficultyEvidence?:QuestionDifficultyEvidence)=>new Map(
  scoreWrongPredictionCandidates(qs,[{attempts}],{...options,difficultyEvidence}).scores.map(x=>[x.questionId,x.riskScore]));
const settings:QuizSettings={mode:"random",questionCount:20,questionOrderMode:"prediction",excludeAiGenerated:true,excludePreviouslyAnswered:true};

test("cold start neutral for absent stats; large coherent difficulty beats tiny extreme and easy",()=>{
  const qs=[q("hard"),q("easy"),q("tiny"),q("missing")];
  const evidence={hard:{totalAttempts:100,correctRate:15},easy:{totalAttempts:100,correctRate:95},tiny:{totalAttempts:1,correctRate:0}};
  const s=scores(qs,[],evidence);
  assert.ok(s.get("hard")!>s.get("tiny")!);
  assert.ok(s.get("tiny")!>=s.get("missing")!);
  assert.ok(s.get("missing")!>s.get("easy")!);
  assert.ok([...s.values()].every(x=>x>0&&x<1));
});
test("wrong, guessed correct, and confident correct separate personal skill risk",()=>{
  const qs=["wrong","guess","confident"].flatMap(t=>[q(t+"1",t),q(t+"2",t),q(t+"3",t)]);
  const s=scores(qs,[a("wrong1",false),a("wrong2",false),a("guess1",true,1),a("guess2",true,1),a("confident1",true),a("confident2",true)]);
  assert.ok(s.get("wrong3")!>s.get("guess3")!&&s.get("guess3")!>s.get("confident3")!);
  assert.equal(s.size,3);
});
test("duplicate and same-day rehearsal do not create additional evidence",()=>{
  const qs=[q("old"),q("fresh")];
  const latest=a("old",false,4);
  const one=scores(qs,[latest]).get("fresh");
  const repeated=scores(qs,[latest,latest,...Array.from({length:20},(_,i)=>a("old",false,4,now-DAY-i*1000))]).get("fresh");
  assert.equal(one,repeated);
});
test("future observation is excluded; stale/recovered summaries shrink",()=>{
  const qs=[q("old"),q("new")];
  const cold=scores(qs,[]).get("new")!;
  const current=scores(qs,[a("old",false,4)]).get("new")!;
  const stale=scores(qs,[a("old",false,4,now-120*DAY)]).get("new")!;
  const summary=scoreWrongPredictionCandidates(qs,[{attempts:[a("old",false,4)],aggregateOnly:true}],options).scores[0].riskScore;
  assert.ok(current>summary&&summary>cold);
  assert.ok(stale<summary);
  const future=scoreWrongPredictionCandidates(qs,[{attempts:[a("old",false,4,now+DAY)]}],options);
  assert.equal(future.seenIds.size,0);
  assert.equal(future.scores.length,2);
});
test("simulation without confidence calibration ignores artificial low confidence",()=>{
  const qs=[q("old"),q("fresh")];
  const without=scoreWrongPredictionCandidates(qs,[{attempts:[a("old",true,1)],settings:{mode:"simulation",questionCount:1,enableConfidenceCalibration:false}}],options).scores[0].riskScore;
  assert.equal(without,scores(qs,[a("old",true,4)]).get("fresh"));
});
test("four exploitation then available exploration, no duplicate or hidden question",()=>{
  const qs=Array.from({length:20},(_,i)=>q("q"+i));
  const evidence=Object.fromEntries(qs.map((x,i)=>[x.id,{totalAttempts:80,correctRate:95-i*4}]));
  const result=buildWrongPredictionOrder(qs,[],{...options,difficultyEvidence:evidence});
  assert.equal(result.ids.length,20);
  assert.equal(new Set(result.ids).size,20);
  assert.equal(result.ids[0],"q19");
  assert.equal(result.ids[4],"q0");
});
test("prediction filters Gregorian range, picks unseen, inserts one due miss after five fresh, keeps all fallback",()=>{
  const fresh=Array.from({length:8},(_,i)=>q("fresh"+i));
  const qs=[q("seenWrong"),q("seenCool"),...fresh,q("out","A",1999),{...q("generated"),sourceType:"AI_GENERATED" as const}];
  const history=[{attempts:[a("seenWrong",false),a("seenCool",true,5,now-1000)]}];
  const ids=createQuestionOrder(qs,history,{...settings,yearFrom:2020,yearTo:2026},options);
  assert.equal(ids.length,10);
  assert.equal(new Set(ids).size,10);
  assert.ok(ids.slice(0,5).every(x=>x.startsWith("fresh")));
  assert.equal(ids[5],"seenWrong");
  assert.equal(ids.at(-1),"seenCool");
  assert.ok(!ids.includes("out")&&!ids.includes("generated"));
});
test("incremental pool learns from earlier in-session answers while only returning remaining questions",()=>{
  const questions=[q("pastA","A"),q("pastB","B"),q("nextA","A"),q("nextB","B")];
  const ids=createQuestionOrder(questions.slice(2),[{attempts:[a("pastA",false),a("pastB",true)]}],
    {...settings,questionCount:2},{...options,historyQuestions:questions});
  assert.deepEqual(ids,["nextA","nextB"]);
});
test("irrelevant votes have no effect and invalid rates are neutral",()=>{
  const qs=[q("q1"),q("q2")];
  const r1={q1:{totalAttempts:10,correctRate:20,chaosCount:0},q2:{totalAttempts:10,correctRate:20,chaosCount:500}};
  const r2={q1:{totalAttempts:10,correctRate:20,chaosCount:999},q2:{totalAttempts:10,correctRate:20,chaosCount:0}};
  assert.deepEqual([...scores(qs,[],r1)], [...scores(qs,[],r2)]);
  assert.deepEqual([...scores(qs,[],{q1:{totalAttempts:100,correctRate:999}})], [...scores(qs,[])]);
});

import { runWrongPredictionBacktest } from "./questionPredictionBacktest";
test("historical replay rankings are unaffected by held-out answer values",()=>{
  const qs=Array.from({length:8},(_,i)=>q("h"+i,i%2?"A":"B"));
  const events=["u","v"].flatMap(learnerKey=>qs.map((question,i)=>({...a(question.id,(i+(learnerKey==="u"?1:0))%3===0,4,i<3?now-(4-i)*DAY:now+(i-2)*DAY),learnerKey})));
  const actual=runWrongPredictionBacktest({questions:qs,events,cutoff:now,k:2});
  const flipped=runWrongPredictionBacktest({questions:qs,events:events.map(e=>Date.parse(e.answeredAt)>=now?{...e,isCorrect:!e.isCorrect}:e),cutoff:now,k:2});
  assert.equal(actual.observedFirstSeen,10);
  assert.equal(actual.topCount,4);
  for(const key of Object.keys(actual.topWrongCounts) as (keyof typeof actual.topWrongCounts)[]){
    assert.equal(actual.topWrongCounts[key]+flipped.topWrongCounts[key],actual.topCount);
  }
});
