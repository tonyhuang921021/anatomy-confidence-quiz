import type { Attempt, Question } from "../types/quiz";
import { scoreWrongPredictionCandidates, buildWrongPredictionOrder, type QuestionDifficultyEvidence } from "./questionPrediction";
import { createQuestionOrder } from "./quizAnalysis";
import { getQuestionPrimaryTag } from "./analysisPrimaryTag";

export type ChronologicalPredictionEvent = Attempt & { learnerKey: string };
type Totals = { count: number; wrong: number };
const DAY=86400000;
const clamp=(n:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,n));
const sigmoid=(x:number)=>1/(1+Math.exp(-x));
export function seededRandom(seed:number) {
  let x=seed>>>0;
  return () => {x=(1664525*x+1013904223)>>>0;return x/4294967296;};
}
function add(map:Map<string,Totals>,id:string,wrong:boolean) {
  const row=map.get(id)??{count:0,wrong:0}; row.count++;row.wrong+=Number(wrong);map.set(id,row);
}
const tagKey=(q:Question)=>JSON.stringify([q.subject,getQuestionPrimaryTag(q)??q.section]);
function shuffle<T>(arr:T[],random:()=>number) {
  const xs=[...arr];for(let i=xs.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[xs[i],xs[j]]=[xs[j],xs[i]];}return xs;
}

/**
 * Time-forward, fixed-cutoff evaluation. Input must be explicitly authorized
 * de-identified chronological events with stable learner keys. The candidate
 * set is the first-seen questions actually answered in the later observation
 * window, not a claim about counterfactual responses to never-attempted items.
 * All personal observations and population difficulty are computed strictly
 * before cutoff; the evaluated learner is subtracted from item difficulty.
 * No future data or current aggregate endpoint is used for fitting/scoring.
 */
export function runWrongPredictionBacktest({
  questions, events, cutoff, k=20, seed=63
}:{
  questions:Question[], events:ChronologicalPredictionEvent[], cutoff:number, k?:number, seed?:number
}) {
  const qMap=new Map(questions.map(q=>[q.id,q]));
  const training=new Map<string,ChronologicalPredictionEvent[]>();
  const future=new Map<string,ChronologicalPredictionEvent[]>();
  const population=new Map<string,Totals>();
  const ownCounts=new Map<string,Map<string,Totals>>();
  const unique=new Set<string>();
  for(const event of [...events].sort((a,b)=>Date.parse(a.answeredAt)-Date.parse(b.answeredAt))){
    const time=Date.parse(event.answeredAt);
    if(!Number.isFinite(time)||time<=0||!event.learnerKey||!qMap.has(event.questionId)||typeof event.isCorrect!=="boolean")continue;
    const id=JSON.stringify([event.learnerKey,event.questionId,time]);
    if(unique.has(id))continue;unique.add(id);
    const target=time<cutoff?training:future;
    const rows=target.get(event.learnerKey)??[];rows.push(event);target.set(event.learnerKey,rows);
    if(time<cutoff){
      add(population,event.questionId,!event.isCorrect);
      const own=ownCounts.get(event.learnerKey)??new Map<string,Totals>();
      add(own,event.questionId,!event.isCorrect);ownCounts.set(event.learnerKey,own);
    }
  }
  const measures=["riskTopK","deployedMixTopK","recentTopK","tagTopK","randomTopK"] as const;
  const topWrong=Object.fromEntries(measures.map(n=>[n,0])) as Record<typeof measures[number],number>;
  let users=0,candidates=0,wrong=0,topCount=0,squared=0,logLoss=0,tagSquared=0,tagLogLoss=0;
  for(const [learner,rows] of future){
    const prior=training.get(learner)??[];
    if(!prior.length)continue;
    const seen=new Set(prior.map(a=>a.questionId));
    const heldout=rows.filter(a=>{if(seen.has(a.questionId))return false;seen.add(a.questionId);return true;});
    if(heldout.length<k)continue;
    const pool=heldout.map(a=>qMap.get(a.questionId)!);
    const label=new Map(heldout.map(a=>[a.questionId,Number(!a.isCorrect)]));
    const evidence:Record<string,{totalAttempts:number,correctRate:number}>={};
    const own=ownCounts.get(learner)!;
    for(const [id,row] of population){
      const n=row.count-(own.get(id)?.count??0);if(n<=0)continue;
      evidence[id]={totalAttempts:n,correctRate:100*(1-(row.wrong-(own.get(id)?.wrong??0))/n)};
    }
    const predictionOptions={historyQuestions:questions,difficultyEvidence:evidence,now:cutoff};
    const model=scoreWrongPredictionCandidates(pool,[{attempts:prior}],predictionOptions).scores;
    if(model.length!==heldout.length)throw Error("holdout leakage or candidate mismatch");
    const latest=new Map(prior.map(a=>[a.questionId,a]));
    const perTag=new Map<string,Totals>(); let priorWrong=0;
    for(const a of latest.values()){add(perTag,tagKey(qMap.get(a.questionId)!),!a.isCorrect);priorWrong+=Number(!a.isCorrect);}
    const global=(priorWrong+0.4*8)/(latest.size+8);
    const simple=pool.map(q=>{const t=perTag.get(tagKey(q));return {questionId:q.id,p:((t?.wrong??0)+global*4)/((t?.count??0)+4)};});
    const mapTag=new Map(simple.map(x=>[x.questionId,x.p]));
    const rng=seededRandom(seed+users*113);
    const ordered={
      riskTopK:shuffle(model,rng).sort((a,b)=>b.riskScore-a.riskScore).map(s=>s.questionId),
      deployedMixTopK:buildWrongPredictionOrder(pool,[{attempts:prior}],{...predictionOptions,random:seededRandom(seed+users*113+1)}).ids,
      recentTopK:createQuestionOrder(pool,[{attempts:prior}],{mode:"random",questionOrderMode:"recent",questionCount:pool.length},{historyQuestions:questions,now:cutoff,random:seededRandom(seed+users*113+2)}),
      tagTopK:shuffle(simple,rng).sort((a,b)=>b.p-a.p).map(s=>s.questionId),
      randomTopK:shuffle(pool.map(q=>q.id),seededRandom(seed+users*113+3))
    };
    for(const name of measures)topWrong[name]+=ordered[name].slice(0,k).reduce((sum,id)=>sum+(label.get(id)??0),0);
    for(const s of model){
      const y=label.get(s.questionId)!; const p=clamp(s.riskScore,0.01,0.99), priorP=clamp(mapTag.get(s.questionId)!,0.01,0.99);
      squared+=(p-y)**2;logLoss-=y*Math.log(p)+(1-y)*Math.log(1-p);
      tagSquared+=(priorP-y)**2;tagLogLoss-=y*Math.log(priorP)+(1-y)*Math.log(1-priorP);wrong+=y;
    }
    candidates+=heldout.length; topCount+=k; users++;
  }
  const precision=Object.fromEntries(measures.map(n=>[n,topCount?topWrong[n]/topCount:null]));
  return { cutoff:new Date(cutoff).toISOString(), users, observedFirstSeen:candidates, topCount,
    baseWrongRate:candidates?wrong/candidates:null, precisionAtK:precision, topWrongCounts:topWrong,
    brier:candidates?{prediction:squared/candidates,tagOnly:tagSquared/candidates}:null,
    logLoss:candidates?{prediction:logLoss/candidates,tagOnly:tagLogLoss/candidates}:null,
    note:"Observed future first-seen candidate sets only; fixed cutoff, other-learner training difficulty. Score metrics do not establish real-world calibration." };
}

/** Deterministic toy cohort, independent latent learner strengths and item difficulty. */
export function makeSyntheticPredictionCohort(seed=2197){
  const rng=seededRandom(seed), cutoff=Date.parse("2026-12-15T00:00:00Z");
  const normal=()=>Math.sqrt(-2*Math.log(Math.max(1e-9,rng())))*Math.cos(2*Math.PI*rng());
  const itemDifficulty=new Map<string,number>();
  const questions:Question[]=Array.from({length:8},(_,tag)=>Array.from({length:24},(_,i)=>{
    const id="synthetic-"+tag+"-"+i; itemDifficulty.set(id,1.25*normal());
    return {id,subject:"解剖學" as const,chapter:"chapter-"+Math.floor(tag/2),section:"skill-"+tag,primaryTag:"skill-"+tag,stem:id,
      options:{A:"A",B:"B",C:"C",D:"D"},answer:"A" as const,explanation:"synthetic",testedConcept:"skill-"+tag,
      sourceType:"MOEX_PAST_EXAM" as const,sourceYear:2017+(i%10)};
  })).flat();
  const events:ChronologicalPredictionEvent[]=[];
  for(let learner=0;learner<200;learner++){
    const learnerKey="synthetic-"+learner, ability=0.7*normal();
    const skill=Array.from({length:8},()=>1.45*normal());
    const order=shuffle(questions,rng).slice(0,100);
    for(let i=0;i<order.length;i++){
      const q=order[i], tag=Number(q.primaryTag!.split("-")[1]);
      const time=i<50?cutoff-(50-i)*0.45*DAY:cutoff+(i-50+1)*0.35*DAY;
      // Non-linear mixture of skill knowledge, discrimination, learning/decay,
      // and an independent random-guess floor; no use of predictor equations.
      const latent=ability+skill[tag]+0.22*Math.sin(i/10+tag)-0.2*(i>=50?1:0);
      const d=itemDifficulty.get(q.id)!;
      const pCorrect=0.15+0.8*sigmoid((latent-d)*(0.7+0.4*Math.abs(d)));
      const isCorrect=rng()<pCorrect;
      const confidence=clamp(Math.round(2.7+1.0*(latent-d)+1.1*normal()),1,5) as Attempt["confidence"];
      events.push({learnerKey,questionId:q.id,isCorrect,confidence,selectedAnswer:isCorrect?"A":"B",correctAnswer:"A",answeredAt:new Date(time).toISOString()});
    }
  }
  return {questions,events,cutoff};
}
