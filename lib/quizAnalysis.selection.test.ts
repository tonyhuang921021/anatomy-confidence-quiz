import assert from "node:assert/strict";
import test from "node:test";
import { buildQuestionHistoryMap, createQuestionOrder, generateAIPrompt } from "./quizAnalysis";
import type { Attempt, Question, QuizSettings } from "../types/quiz";

function makeQuestion(id: string, sourceYear?: number): Question {
  return {
    id,
    subject: "解剖學",
    chapter: "測試章",
    section: "測試節",
    stem: `題目 ${id}`,
    options: {
      A: "A",
      B: "B",
      C: "C",
      D: "D"
    },
    answer: "A",
    explanation: "測試詳解",
    testedConcept: "測試概念",
    sourceType: "MOEX_PAST_EXAM",
    sourceYear
  };
}

function makePaperQuestion(
  id: string,
  paperCode: string,
  originalQuestionNumber: number,
  stem = `題目 ${id}`
): Question {
  return {
    ...makeQuestion(id),
    stem,
    examCode: "TEST",
    paperCode,
    originalQuestionNumber
  };
}

function makeAttempt(questionId: string, index: number): Attempt {
  return {
    questionId,
    selectedAnswer: "A",
    correctAnswer: "A",
    isCorrect: true,
    confidence: 4,
    answeredAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString()
  };
}

const baseSettings: QuizSettings = {
  mode: "random",
  questionCount: 10,
  subjectFilter: "解剖學",
  excludeAiGenerated: true,
  excludePreviouslyAnswered: true
};

test("隨機刷題快完成時，剩下的未做題要先全部排進下一輪", () => {
  const questions = Array.from({ length: 20 }, (_, index) => makeQuestion(`q-${index + 1}`));
  const attemptedIds = questions.slice(0, 13).map((question) => question.id);
  const unseenIds = questions.slice(13).map((question) => question.id);
  const order = createQuestionOrder(
    questions,
    [{ attempts: attemptedIds.map(makeAttempt) }],
    baseSettings
  );

  assert.equal(order.length, 10);
  for (const id of unseenIds) {
    assert.ok(order.includes(id), `${id} should be included before old questions fill the round`);
  }
});

test("未做題用完後，做過的題目依距離上次作答最久者先補入", () => {
  const questions = Array.from({ length: 5 }, (_, index) => makeQuestion(`q-${index + 1}`));
  const order = createQuestionOrder(
    questions,
    [{ attempts: questions.slice(0, 4).map((question, index) => makeAttempt(question.id, index)) }],
    {
      ...baseSettings,
      questionCount: 3
    }
  );

  assert.deepEqual(order, ["q-5", "q-1", "q-2"]);
});

test("近年穿插模式真的每兩到三題未做題插入一題近期複習", () => {
  const unseenQuestions = Array.from({ length: 8 }, (_, index) =>
    makeQuestion(`unseen-${index + 1}`, 2025 - (index % 2))
  );
  const recentSeen = makeQuestion("seen-recent", 2026);
  const olderSeen = makeQuestion("seen-older", 2020);
  const questions = [...unseenQuestions, recentSeen, olderSeen];
  const order = createQuestionOrder(
    questions,
    [{ attempts: [makeAttempt(recentSeen.id, 0), makeAttempt(olderSeen.id, 0)] }],
    {
      ...baseSettings,
      questionCount: questions.length,
      questionOrderMode: "recent"
    },
    { now: Date.UTC(2026, 0, 10), random: () => 0.5 }
  );

  assert.equal(order[2], recentSeen.id);
  assert.equal(order[6], olderSeen.id);
  assert.ok(order.slice(0, 2).every((id) => id.startsWith("unseen-")));
  assert.ok(order.slice(3, 6).every((id) => id.startsWith("unseen-")));
});

test("弱點補強快完成時，也要先抓未做題再用舊題補滿", () => {
  const questions = Array.from({ length: 20 }, (_, index) => makeQuestion(`q-${index + 1}`));
  const attemptedIds = questions.slice(0, 13).map((question) => question.id);
  const unseenIds = questions.slice(13).map((question) => question.id);
  const order = createQuestionOrder(
    questions,
    [{ attempts: attemptedIds.map(makeAttempt) }],
    {
      ...baseSettings,
      mode: "weakness"
    }
  );

  assert.equal(order.length, 10);
  for (const id of unseenIds) {
    assert.ok(order.includes(id), `${id} should be included before old questions fill the round`);
  }
});

test("開始頁帶入剩餘未做題時，散題要優先照這批題目往前排", () => {
  const questions = Array.from({ length: 30 }, (_, index) => makeQuestion(`q-${index + 1}`));
  const attemptedIds = questions.slice(0, 22).map((question) => question.id);
  const priorityQuestionIds = ["q-30", "q-29", "q-28", "q-27", "q-26", "q-25", "q-24", "q-23"];
  const order = createQuestionOrder(
    questions,
    [{ attempts: attemptedIds.map(makeAttempt) }],
    {
      ...baseSettings,
      priorityQuestionIds
    }
  );

  assert.deepEqual(order.slice(0, priorityQuestionIds.length), priorityQuestionIds);
});

test("弱點分析指定的整池順序不會被散題隨機排序洗掉", () => {
  const questions = Array.from({ length: 12 }, (_, index) => makeQuestion(`focus-${index + 1}`));
  const customQuestionIds = [
    "focus-12",
    "focus-10",
    "focus-8",
    "focus-6",
    "focus-4",
    "focus-2",
    "focus-11",
    "focus-9",
    "focus-7",
    "focus-5",
    "focus-3",
    "focus-1"
  ];
  const order = createQuestionOrder(questions, [], {
    ...baseSettings,
    questionCount: 10,
    customQuestionIds,
    preserveCustomQuestionOrder: true
  });

  assert.deepEqual(order, customQuestionIds.slice(0, 10));
});

test("開始頁帶入剩餘未做題時，散題會交錯不同考卷來源", () => {
  const questions = [
    makePaperQuestion("p1-q1", "P1", 1),
    makePaperQuestion("p1-q2", "P1", 2),
    makePaperQuestion("p1-q3", "P1", 3),
    makePaperQuestion("p2-q1", "P2", 1),
    makePaperQuestion("p2-q2", "P2", 2),
    makePaperQuestion("p2-q3", "P2", 3),
    makePaperQuestion("p3-q1", "P3", 1),
    makePaperQuestion("p3-q2", "P3", 2),
    makePaperQuestion("p3-q3", "P3", 3)
  ];
  const questionMap = new Map(questions.map((question) => [question.id, question] as const));
  const order = createQuestionOrder(questions, [], {
    ...baseSettings,
    questionCount: 6,
    priorityQuestionIds: questions.map((question) => question.id)
  });

  assert.deepEqual(
    order.map((id) => questionMap.get(id)?.paperCode),
    ["P1", "P2", "P3", "P1", "P2", "P3"]
  );
});

test("括號開頭的承上題會和前題綁在同一輪", () => {
  const parent = makePaperQuestion("case-parent", "P1", 20, "病人前情提要");
  const followUp = makePaperQuestion("case-follow-up", "P1", 21, "（承上題）下一步最適合的處置是？");
  const order = createQuestionOrder([parent, followUp], [], {
    ...baseSettings,
    questionCount: 1,
    priorityQuestionIds: [followUp.id]
  });

  assert.deepEqual(order, [parent.id, followUp.id]);
});

test("抽到題組第一題時，也會帶入後續連續承上題", () => {
  const parent = makePaperQuestion("case-start", "P1", 30, "病人前情提要");
  const followUpOne = makePaperQuestion("case-follow-up-1", "P1", 31, "承上題，最可能的診斷是？");
  const followUpTwo = makePaperQuestion("case-follow-up-2", "P1", 32, "承上題，最適合的治療是？");
  const distractor = makePaperQuestion("other-question", "P2", 1);
  const order = createQuestionOrder([parent, followUpOne, followUpTwo, distractor], [], {
    ...baseSettings,
    questionCount: 3,
    priorityQuestionIds: [parent.id, distractor.id]
  });

  assert.deepEqual(order, [parent.id, followUpOne.id, followUpTwo.id]);
});

test("剩餘未做題已在上一回答過後，不會再被 priority 當作未做題排入", () => {
  const questions = Array.from({ length: 30 }, (_, index) => makeQuestion(`q-${index + 1}`));
  const attemptedIds = questions.slice(0, 22).map((question) => question.id);
  const justAnsweredId = "q-30";
  const priorityQuestionIds = ["q-30", "q-29", "q-28", "q-27", "q-26", "q-25", "q-24", "q-23"];
  const order = createQuestionOrder(
    questions,
    [{ attempts: [...attemptedIds, justAnsweredId].map(makeAttempt) }],
    {
      ...baseSettings,
      priorityQuestionIds
    }
  );

  assert.equal(order.includes(justAnsweredId), false);
  assert.deepEqual(order.slice(0, priorityQuestionIds.length - 1), priorityQuestionIds.slice(1));
});

test("錯題完成 streak 只看最近一次答錯後的連續答對，不被低信心答對重置", () => {
  const questionId = "q-wrong-review";
  const attempts: Attempt[] = [
    {
      questionId,
      selectedAnswer: "B",
      correctAnswer: "A",
      isCorrect: false,
      confidence: 4,
      answeredAt: new Date(Date.UTC(2026, 0, 1)).toISOString()
    },
    {
      questionId,
      selectedAnswer: "A",
      correctAnswer: "A",
      isCorrect: true,
      confidence: 2,
      answeredAt: new Date(Date.UTC(2026, 0, 2)).toISOString()
    },
    {
      questionId,
      selectedAnswer: "A",
      correctAnswer: "A",
      isCorrect: true,
      confidence: 2,
      answeredAt: new Date(Date.UTC(2026, 0, 3)).toISOString()
    }
  ];

  const history = buildQuestionHistoryMap([{ attempts }]).get(questionId);

  assert.equal(history?.wrong, 1);
  assert.equal(history?.correct, 2);
  assert.equal(history?.correctStreakAfterLatestWrong, 2);
  assert.equal(history?.correctStreakAfterLatestRisk, 0);
});

test("錯題複習只收到錯題池時，不會用未做過題目補滿", () => {
  const reviewQuestion = makeQuestion("q-review-only");
  const order = createQuestionOrder(
    [reviewQuestion],
    [
      {
        attempts: [
          {
            questionId: reviewQuestion.id,
            selectedAnswer: "B",
            correctAnswer: "A",
            isCorrect: false,
            confidence: 4,
            answeredAt: new Date(Date.UTC(2026, 0, 4)).toISOString()
          }
        ]
      }
    ],
    {
      ...baseSettings,
      mode: "review",
      questionCount: 10,
      strictCustomQuestionPool: true,
      customQuestionIds: [reviewQuestion.id],
      customPoolLabel: "散題錯題庫"
    }
  );

  assert.deepEqual(order, [reviewQuestion.id]);
});

test("AI prompt 會保留模擬考作答時打叉排除的選項", () => {
  const question = makeQuestion("q-elimination");
  const attempt: Attempt = {
    questionId: question.id,
    selectedAnswer: "B",
    correctAnswer: "A",
    isCorrect: false,
    confidence: 4,
    eliminatedOptions: ["C", "D"],
    answeredAt: new Date(Date.UTC(2026, 0, 4)).toISOString()
  };

  const prompt = generateAIPrompt([attempt], [question], [{ attempts: [attempt] }], [question], {
    detailLevel: "concise"
  });

  assert.match(prompt, /作答時打叉排除：C、D/);
});

const TEST_NOW = Date.parse("2026-12-31T03:00:00Z");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const recentSettings = { ...baseSettings, questionOrderMode: "recent" as const };
const eventAt = (questionId: string, hoursAgo: number, correct = true, confidence: Attempt["confidence"] = 4): Attempt => ({
  ...makeAttempt(questionId, 0),
  answeredAt: new Date(TEST_NOW - hoursAgo * HOUR_MS).toISOString(),
  selectedAnswer: correct ? "A" : "B",
  isCorrect: correct,
  confidence
});
const adaptive = (questions: Question[], attempts: Attempt[], count: number, random = () => 0.5) =>
  createQuestionOrder(questions, [{ attempts }], { ...recentSettings, questionCount: count }, { now: TEST_NOW, random });

test("近年穿插：錯題和猜對題到期優先，剛答對不強迫重複", () => {
  const questions = ["wrong", "guess", "uncertain", "mastered", "recent", ...Array.from({ length: 12 }, (_, i) => "fresh-" + i)].map(id => makeQuestion(id, 2026));
  const order = adaptive(questions, [
    eventAt("wrong", 2, false), eventAt("guess", 5, true, 1),
    eventAt("uncertain", 6, true, 3),
    eventAt("mastered", 72), eventAt("mastered", 24),
    eventAt("recent", 1)
  ], 11);
  assert.equal(order[2], "wrong");
  assert.ok(order.includes("guess"));
  assert.ok(order.includes("uncertain"));
  assert.ok(!order.includes("mastered"));
  assert.ok(!order.includes("recent"));
  assert.equal(new Set(order).size, 11);
});

test("不同天連續答對才延長間隔，同日重做或 duplicate 不會進階", () => {
  const questions = ["spaced", "same-day", "duplicate", ...Array.from({ length: 8 }, (_, i) => "fresh-" + i)].map(id => makeQuestion(id, 2026));
  const sameDay = eventAt("duplicate", 30);
  const order = adaptive(questions, [
    eventAt("spaced", 60), eventAt("spaced", 30),
    eventAt("same-day", 31), eventAt("same-day", 30),
    sameDay, sameDay, sameDay
  ], 8);
  assert.ok(!order.includes("spaced"));
  assert.ok(order.includes("same-day"));
  assert.ok(order.includes("duplicate"));
});

test("答錯重置熟練 streak；隔幾回後仍有複習機會", () => {
  const questions = ["lapse", "mastered", ...Array.from({ length: 6 }, (_, i) => "fresh-" + i)].map(id => makeQuestion(id, 2026));
  const history = [
    eventAt("lapse", 240), eventAt("lapse", 168), eventAt("lapse", 72), eventAt("lapse", 1, false),
    eventAt("mastered", 240), eventAt("mastered", 168), eventAt("mastered", 72)
  ];
  const order = adaptive(questions, history, 6);
  assert.equal(order[2], "lapse");
  assert.ok(!order.includes("mastered"));
  const later = createQuestionOrder(questions, [{ attempts: history }], { ...recentSettings, questionCount: 8 }, { now: TEST_NOW + 14 * DAY_MS, random: () => 0.5 });
  assert.ok(later.includes("mastered"));
});

test("近年穿插：全部熟練但尚未到期，仍能補足使用者需求，不刪題", () => {
  const questions = Array.from({ length: 20 }, (_, i) => makeQuestion("q-" + i, 2026));
  const history = questions.map(q => eventAt(q.id, 1));
  const order = adaptive(questions, history, 20);
  assert.equal(order.length, 20);
  assert.equal(new Set(order).size, 20);
});

test("近年穿插：大量弱項證據提高新題比例，但其他章節仍有機會", () => {
  const questions = ["weak", "strong"].flatMap(chapter => Array.from({ length: 60 }, (_, i) => ({
    ...makeQuestion(chapter + "-" + i, 2026),
    chapter, section: chapter
  })));
  const attempts = questions.filter(q => Number(q.id.split("-")[1]) < 20)
    .map(q => eventAt(q.id, 0.1, q.chapter === "strong"));
  let weak = 0, strong = 0;
  let seed = 97;
  const rng = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32);
  for (let i = 0; i < 200; i++) {
    for (const id of adaptive(questions, attempts, 10, rng)) {
      if (id.startsWith("weak-")) weak++;
      else strong++;
      assert.ok(Number(id.split("-")[1]) >= 20, "cooling question must not displace fresh ones");
    }
  }
  assert.ok(weak > strong * 1.3, `weak=${weak} strong=${strong}`);
  assert.ok(strong > 250, `strong=${strong}`);
  console.log(`weakness-weighted synthetic sample: weak=${weak}, strong=${strong}`);
});

test("近年穿插：連續刷六回前四十題不被單一熟練題佔據；完整題池可覆蓋", () => {
  const questions = Array.from({ length: 60 }, (_, i) => makeQuestion("q-" + i, 2026 - (i % 10)));
  const attempts: Attempt[] = [];
  const allIds = new Set<string>();
  for (let i = 0; i < 6; i++) {
    const order = adaptive(questions, attempts, 10);
    assert.equal(order.length, 10);
    assert.equal(new Set(order).size, 10);
    assert.ok(order.every(id => !allIds.has(id)), "new questions available, completed ones cooling");
    order.forEach(id => { allIds.add(id); attempts.push(eventAt(id, 0.1)); });
  }
  assert.equal(allIds.size, 60);
});

test("近年穿插：冷啟動、年份篩選與同一題池補滿", () => {
  const questions = Array.from({ length: 100 }, (_, i) => makeQuestion("q-" + i, i % 2 ? 2026 : 2021));
  const order = createQuestionOrder(questions, [], { ...recentSettings, questionCount: 100, yearFrom: 115, yearTo: 115 }, { now: TEST_NOW, random: () => 0.5 });
  assert.equal(order.length, 50);
  assert.equal(new Set(order).size, 50);
  assert.ok(order.every(id => Number(id.split("-")[1]) % 2 === 1));
});

test("近年穿插：連續載入批次保留已做題的弱點證據但不會抽回已載入題", () => {
  const all = ["weak", "strong"].flatMap(chapter => Array.from({ length: 12 }, (_, i) => ({ ...makeQuestion(chapter + "-" + i, 2026), chapter, section: chapter })));
  const loaded = all.filter(q => Number(q.id.split("-")[1]) < 6);
  const remaining = all.filter(q => !loaded.includes(q));
  const order = createQuestionOrder(remaining, [{ attempts: loaded.map(q => eventAt(q.id, 1, q.chapter === "strong")) }], { ...recentSettings, questionCount: 4 }, { now: TEST_NOW, random: () => 0.5, historyQuestions: all });
  assert.ok(order.every(id => id.startsWith("weak-") && Number(id.split("-")[1]) >= 6));
});

test("相同正式考點標籤即使舊章節名稱不同，也可利用弱點證據", () => {
  const weak = Array.from({ length: 6 }, (_, i) => ({ ...makeQuestion("history-" + i, 2026), chapter: "歷史章", primaryTag: "解剖學－骨盆與會陰" }));
  const strong = Array.from({ length: 6 }, (_, i) => ({ ...makeQuestion("stable-" + i, 2026), chapter: "歷史章", primaryTag: "解剖學－頭頸" }));
  const fresh = [
    { ...makeQuestion("new-pelvis", 2026), chapter: "其他章", primaryTag: "解剖學－骨盆與會陰" },
    { ...makeQuestion("new-head", 2026), chapter: "其他章", primaryTag: "解剖學－頭頸" }
  ];
  const order = adaptive([...weak, ...strong, ...fresh], [...weak.map(q => eventAt(q.id, 0.1, false)), ...strong.map(q => eventAt(q.id, 0.1))], 2);
  assert.deepEqual(order, ["new-pelvis", "new-head"]);
});

test("僅有摘要的最後一次答對無法推進既有間隔熟練 streak", () => {
  const questions = ["q-aggregate", ...Array.from({ length: 4 }, (_, i) => "fresh-" + i)].map(id => makeQuestion(id, 2026));
  const order = createQuestionOrder(questions, [
    { attempts: [eventAt("q-aggregate", 75)] },
    { attempts: [eventAt("q-aggregate", 30)], aggregateOnly: true }
  ], { ...recentSettings, questionCount: 4 }, { now: TEST_NOW, random: () => 0.5 });
  assert.ok(order.includes("q-aggregate"), "summary alone cannot establish a three-day cooldown");
});
