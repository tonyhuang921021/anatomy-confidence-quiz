import type { Attempt, Question, QuizSettings } from "../types/quiz";
import { getQuestionPrimaryTag } from "./analysisPrimaryTag";

/** Current aggregate all-attempt rates; deliberately no vote fields. */
export type QuestionDifficultyEvidence = Readonly<Record<string, {
  totalAttempts: number;
  correctRate: number; // 0–100 percent
}>>;
export type PredictionHistorySession = {
  attempts: Attempt[];
  settings?: QuizSettings;
  aggregateOnly?: boolean;
};
export type PredictionOptions = {
  historyQuestions?: Question[];
  difficultyEvidence?: QuestionDifficultyEvidence;
  now?: number;
  random?: () => number;
};
type Observation = { time: number; risk: number; summaryOnly: boolean };
type EvidenceRow = { q: Question; baseLogit: number; risk: number; weight: number };
type ScoredQuestion = { questionId: string; riskScore: number; hasDifficulty: boolean };
const DAY = 24 * 60 * 60 * 1000;
const HOUR = DAY / 24;
const BASE_RISK = 0.4;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const subjectKey = (q: Question) => q.subject;
const chapterKey = (q: Question) => JSON.stringify([q.subject, q.chapter]);
const conceptKey = (q: Question) => {
  const tag = getQuestionPrimaryTag(q);
  return tag && (q.primaryTag?.trim() || tag !== q.section.trim()) ? JSON.stringify([q.subject, "tag", tag]) : JSON.stringify([q.subject, q.chapter, q.section]);
};

/**
 * Transparent, bounded logistic knowledge-tracing heuristic, Rasch-inspired
 * item difficulty + hierarchical personal skill offsets. Not a trained or
 * calibrated probability model. All inputs are available locally except the
 * optional existing aggregate question-search ranking.
 */
export function scoreWrongPredictionCandidates(
  candidates: Question[],
  sessions: PredictionHistorySession[],
  options: PredictionOptions = {}
): { scores: ScoredQuestion[]; seenIds: Set<string> } {
  const now = options.now ?? Date.now();
  const questions = [...new Map((options.historyQuestions ?? candidates).concat(candidates).map(q => [q.id, q])).values()];
  const qmap = new Map(questions.map(q => [q.id, q]));
  const difficultyEvidence = options.difficultyEvidence ?? {};
  const rawDifficulty = (id: string) => {
    const item = difficultyEvidence[id];
    if (!item || !Number.isFinite(item.totalAttempts) || item.totalAttempts < 1 ||
        !Number.isFinite(item.correctRate) || item.correctRate < 0 || item.correctRate > 100) return null;
    return { n: Math.min(150, Math.floor(item.totalAttempts)), wrongRate: 1 - item.correctRate / 100 };
  };
  let populationWrong = BASE_RISK * 80;
  let populationWeight = 80;
  for (const q of questions) {
    const stat = rawDifficulty(q.id);
    if (!stat) continue;
    const weight = Math.min(30, stat.n);
    populationWrong += weight * stat.wrongRate;
    populationWeight += weight;
  }
  const neutral = clamp(populationWrong / populationWeight, 0.1, 0.9);
  const difficulty = new Map<string, number>();
  const hasDifficulty = new Set<string>();
  for (const q of questions) {
    const stat = rawDifficulty(q.id);
    if (!stat) {
      difficulty.set(q.id, logit(neutral));
      continue;
    }
    hasDifficulty.add(q.id);
    // Shrink sparse/extreme repeated-attempt aggregates toward the population
    // prior. Temper log-odds change because these are not first-attempt rates.
    const shrunk = clamp((stat.wrongRate * stat.n + neutral * 40) / (stat.n + 40), 0.05, 0.95);
    difficulty.set(q.id, logit(neutral) + 0.8 * clamp(logit(shrunk) - logit(neutral), -1.8, 1.8));
  }

  const seenIds = new Set<string>();
  const histories = new Map<string, Map<number, Observation>>();
  for (const session of sessions) {
    const confidenceAvailable = session.settings?.mode !== "simulation" || session.settings.enableConfidenceCalibration !== false;
    for (const attempt of session.attempts ?? []) {
      if (!qmap.has(attempt.questionId) || !["A", "B", "C", "D", "E"].includes(attempt.selectedAnswer) ||
          typeof attempt.isCorrect !== "boolean") continue;
      const time = Date.parse(attempt.answeredAt);
      // Undated historical answers count as seen, but cannot establish mastery,
      // spacing or a time-dependent probability. Ignore future observations.
      if (Number.isFinite(time) && time > now) continue;
      seenIds.add(attempt.questionId);
      if (!Number.isFinite(time) || time <= 0) continue;
      const confidence = confidenceAvailable ? attempt.confidence : undefined;
      const risk = !attempt.isCorrect ? 1
        : confidence === 1 ? 0.6
        : confidence === 2 ? 0.42
        : confidence === 3 ? 0.16
        : 0;
      const row = { time, risk, summaryOnly: session.aggregateOnly === true };
      const rows = histories.get(attempt.questionId) ?? new Map<number, Observation>();
      const old = rows.get(time);
      // Real dated observation wins over summary fallback; conflicting equal
      // timestamps conservatively preserve higher risk.
      if (!old || (old.summaryOnly && !row.summaryOnly) ||
          (old.summaryOnly === row.summaryOnly && old.risk < row.risk)) rows.set(time, row);
      histories.set(attempt.questionId, rows);
    }
  }

  const evidence: EvidenceRow[] = [];
  for (const [id, entries] of histories) {
    const q = qmap.get(id)!;
    const ordered = [...entries.values()].sort((a, b) => b.time - a.time);
    const latest = ordered[0];
    const selected = [latest];
    if (!latest.summaryOnly) {
      // Same-day drills cannot manufacture extra independent evidence.
      for (const entry of ordered.slice(1)) {
        if (!entry.summaryOnly && selected.length < 3 &&
            selected[selected.length - 1].time - entry.time >= 12 * HOUR &&
            Math.floor((selected[selected.length - 1].time + 8 * HOUR) / DAY) !== Math.floor((entry.time + 8 * HOUR) / DAY)) {
          selected.push(entry);
        }
      }
    }
    for (let i = 0; i < selected.length; i++) {
      const row = selected[i];
      const weight = (i === 0 ? 1 : 0.2) * (row.summaryOnly ? 0.45 : 1) * Math.pow(0.5, (now - row.time) / (28 * DAY));
      if (weight >= 0.015) evidence.push({ q, baseLogit: difficulty.get(id)!, risk: row.risk, weight });
    }
  }

  // Ridge-regularized one-dimensional logistic update: every hierarchy level
  // shrinks toward its parent, so one miss cannot dominate a whole skill.
  // A given observation contributes at most 1.4 total weight per item.
  function fit(rows: EvidenceRow[], parent: number, ridge: number) {
    if (!rows.length) return parent;
    let offset = parent;
    for (let iteration = 0; iteration < 5; iteration++) {
      let gradient = -ridge * (offset - parent);
      let curvature = ridge;
      for (const row of rows) {
        const p = sigmoid(row.baseLogit + offset);
        gradient += row.weight * (row.risk - p);
        curvature += row.weight * p * (1 - p);
      }
      offset = clamp(offset + gradient / curvature, -2, 2);
    }
    return offset;
  }
  function group(key: (q: Question) => string) {
    const buckets = new Map<string, EvidenceRow[]>();
    for (const row of evidence) {
      const k = key(row.q);
      const rows = buckets.get(k) ?? [];
      rows.push(row);
      buckets.set(k, rows);
    }
    return buckets;
  }
  const global = fit(evidence, 0, 3);
  const subjects = new Map<string, number>();
  for (const [key, rows] of group(subjectKey)) subjects.set(key, fit(rows, global, 4));
  const subjectOffset = (q: Question) => subjects.get(subjectKey(q)) ?? global;
  const chapters = new Map<string, number>();
  for (const [key, rows] of group(chapterKey)) chapters.set(key, fit(rows, subjectOffset(rows[0].q), 3.5));
  const chapterOffset = (q: Question) => chapters.get(chapterKey(q)) ?? subjectOffset(q);
  const concepts = new Map<string, number>();
  for (const [key, rows] of group(conceptKey)) {
    const weight = rows.reduce((sum, row) => sum + row.weight, 0);
    const parent = rows.reduce((sum, row) => sum + row.weight * chapterOffset(row.q), 0) / weight;
    concepts.set(key, fit(rows, parent, 2.5));
  }
  const scores = candidates.filter(q => !seenIds.has(q.id)).map(q => ({
    questionId: q.id,
    riskScore: clamp(sigmoid(difficulty.get(q.id)! + (concepts.get(conceptKey(q)) ?? chapterOffset(q))), 0.05, 0.95),
    hasDifficulty: hasDifficulty.has(q.id)
  }));
  return { scores, seenIds };
}

/** Four high-risk unseen items then one exploration item, without replacement. */
export function buildWrongPredictionOrder(
  questions: Question[],
  sessions: PredictionHistorySession[],
  options: PredictionOptions = {}
) {
  const { scores, seenIds } = scoreWrongPredictionCandidates(questions, sessions, options);
  const random = options.random ?? Math.random;
  const priority = scores.map(s => ({ ...s, tie: random() }))
    .sort((a, b) => b.riskScore - a.riskScore || a.tie - b.tie || a.questionId.localeCompare(b.questionId));
  const exploration = scores.map(s => s.questionId);
  for (let i = exploration.length - 1; i > 0; i--) {
    const j = clamp(Math.floor(random() * (i + 1)), 0, i);
    [exploration[i], exploration[j]] = [exploration[j], exploration[i]];
  }
  const used = new Set<string>();
  let p = 0, e = 0;
  const ids: string[] = [];
  while (ids.length < priority.length) {
    let id: string | undefined;
    if (ids.length % 5 === 4) {
      while (e < exploration.length && used.has(exploration[e])) e++;
      id = exploration[e++];
    }
    if (!id) {
      while (p < priority.length && used.has(priority[p].questionId)) p++;
      id = priority[p++]?.questionId;
    }
    if (!id) break;
    used.add(id);
    ids.push(id);
  }
  return { ids, seenIds };
}
