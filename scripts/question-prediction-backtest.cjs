// Compile with: tsc -p tsconfig.quiz-analysis-test.json --outDir /tmp/quiz-analysis-prediction
// Run: node scripts/question-prediction-backtest.cjs /tmp/quiz-analysis-prediction/lib/questionPredictionBacktest.js
// Authorized de-identified real JSON input may be passed as 2nd arg: {questions,events,cutoff,k?}.
// No network, no DB access, no identifiers emitted.
const fs=require("node:fs");
const path=require("node:path");
const modulePath=path.resolve(process.argv[2]??"/private/tmp/anatomy-quiz-analysis-tests/lib/questionPredictionBacktest.js");
const {runWrongPredictionBacktest,makeSyntheticPredictionCohort}=require(modulePath);
const input=process.argv[3]?JSON.parse(fs.readFileSync(process.argv[3],"utf8")):makeSyntheticPredictionCohort();
if(typeof input.cutoff==="string")input.cutoff=Date.parse(input.cutoff);
if(!Number.isFinite(input.cutoff))throw Error("cutoff must be an ISO timestamp or milliseconds");
console.log(JSON.stringify({dataset:process.argv[3]?"authorized provided observations":"SYNTHETIC ONLY",...runWrongPredictionBacktest(input)},null,2));
