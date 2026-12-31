import { archiveLegacyCompletionBytes, readCompletionJournal, writeCompletionJournal } from "./completionJournal";
import {normalizedExamFlags,mergeExamFlags} from "./examQuestionFlags";
import {acceptCanonicalCompletion,isAcceptedCompletion,mergeCanonicalAnswerEdits,materializeAnswerEdits,syncAnswerEditGrades} from "./quizAnswerEdits";
import { materializeExamSession, mergeExamSessionCopies } from "./examSessionSync";
import {
  ConfidenceLevel,
  ErrorType,
  OptionKey,
  Question,
  QuestionExplanationOverride,
  QuizSession,
  QuizSettings
} from "../types/quiz";
import { normalizeQuestionExplanationOverride as normalizeQuestionExplanationOverridePayload } from "./questionExplanationFormat";
import { normalizePracticeYearRange } from "./practiceYears";
import { hasReviewedExplanation } from "./reviewedExplanations";
import {
  hasAnswerKeyRevision,
  regradeSessionForCurrentAnswerKey
} from "./answerKeyRevisions";

const CURRENT_SESSION_KEY = "anatomy-confidence-current-session";
const CURRENT_SESSION_DISCARDS_KEY = "anatomy-confidence-current-session-discards";
const COMPLETED_SESSIONS_KEY = "anatomy-confidence-completed-sessions";
const CLOUD_COMPLETED_SESSIONS_KEY = "anatomy-confidence-cloud-completed-sessions";
const PENDING_COMPLETED_SESSION_UPLOADS_KEY = "anatomy-confidence-pending-completed-session-uploads";
const RECENT_COMPLETED_SESSION_HANDOFF_KEY = "anatomy-confidence-recent-completed-session-handoff";
const COMPLETED_QUESTION_HISTORY_KEY = "anatomy-confidence-completed-question-history";
const QUIZ_SETTINGS_KEY = "anatomy-confidence-quiz-settings";
const QUESTION_EXPLANATION_OVERRIDES_KEY = "anatomy-confidence-question-explanation-overrides";
const HOME_TONE_MODE_KEY = "anatomy-confidence-home-tone-mode";
const THEME_MODE_KEY = "anatomy-confidence-theme-mode";
const PRACTICE_YEAR_RANGE_KEY = "anatomy-confidence-practice-year-range";
const PRACTICE_QUESTION_COUNT_KEY = "anatomy-confidence-practice-question-count";
const PRACTICE_STOP_AFTER_REVIEW_KEY = "anatomy-confidence-practice-stop-after-review";
const PRACTICE_FAST_ANSWER_MODE_KEY = "anatomy-confidence-practice-fast-answer-mode";
const REVIEW_COMPLETION_THRESHOLD_KEY = "anatomy-confidence-review-completion-threshold";
const SIMULATION_CONFIDENCE_CALIBRATION_KEY = "anatomy-confidence-simulation-confidence-calibration";
const PHARMACOLOGY_REVERSE_SWIPE_KEY = "anatomy-confidence-pharmacology-reverse-swipe";
const KEYBOARD_QUESTION_NAVIGATION_KEY = "anatomy-confidence-keyboard-question-navigation";
const SIMULATION_OPTION_ELIMINATION_KEY = "anatomy-confidence-simulation-option-elimination";
const ACTIVE_USER_KEY = "anatomy-confidence-active-user-id";
const GUEST_USER_ID = "guest";
// Failed browser persistence must not roll a confirmed explanation back to old disk bytes.
// Null values are explicit server restores to no override, not missing cache entries.
const questionExplanationMemoryOverlay = new Map<string, Record<string, QuestionExplanationOverride|null>>();
const migratingCompletionArchives = new Set<string>();
const completionJournalMemory = new Map<string, Map<string, Awaited<ReturnType<typeof readCompletionJournal>>[number]>>();
const completedSessionsMemoryCache = new Map<string, QuizSession[]>();
// Full cloud reads may exceed browser storage. Bounded cross-tab freshness hints
// must not evict this owner-scoped source when they invalidate derived caches.
const fullCloudCompletedSessionsMemory = new Map<string, QuizSession[]>();
const completedSessionIdMemoryCache = new Map<string, Set<string>>();
const completedQuestionHistoryMemoryCache = new Map<string, CompletedQuestionHistoryEntry[]>();
const COMPLETED_SESSIONS_HEAVY_READ_LIMIT = 160_000;
const COMPLETED_SESSIONS_UPLOAD_RECOVERY_READ_LIMIT = 1_500_000;
const COMPLETED_SESSIONS_RECENT_RECOVERY_LIMIT = 240;
const CLOUD_COMPLETED_SESSIONS_FALLBACK_LIMITS = [500, 300, 180, 90] as const;
const PENDING_COMPLETED_SESSION_UPLOAD_LIMIT = 240;
const RECENT_COMPLETED_SESSION_HANDOFF_LIMIT = 24;
const COMPLETED_STORAGE_SYNC_CHANNEL = "anatomy-confidence-completed-storage-sync";
const COMPLETED_STORAGE_SYNC_SOURCE_ID = `tab-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2)}`;
const CURRENT_SESSION_DISCARD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type CompletedStorageSyncChange = {
  sourceId: string;
  userId?: string;
  sessions?: boolean;
  pending?: boolean;
  history?: boolean;
  current?: boolean;
  completedSessions?: QuizSession[];
  historyEntries?: CompletedQuestionHistoryEntry[];
  resetHistory?: boolean;
};

type CompletedSessionStorageMutationOptions = {
  notify?: boolean;
  broadcast?: boolean;
  preserveCompletedSessionCache?: boolean;
};

type LoadCompletedSessionsOptions = {
  includeFullLocalHistory?: boolean;
};

let completedStorageSyncInstalled = false;
let completedStorageSyncInstalledWindow: Window | null = null;
let completedStorageSyncChannel: BroadcastChannel | null | undefined;

export type CompletedQuestionHistoryEntry = {
  questionId: string;
  attempts: number;
  correct: number;
  wrong: number;
  lowConfidence: number;
  overconfidence: number;
  lastAttemptedAt: string;
  lastAttemptCorrect: boolean;
  latestErrorType?: ErrorType;
  latestSelectedAnswer: OptionKey;
  latestCorrectAnswer: OptionKey;
  latestConfidence: ConfidenceLevel;
};

const isBrowser = () => typeof window !== "undefined";

/** Preserve undecodable source bytes before replacing any history cache/queue.
 * Reads are side-effect free; recovery archives are never a result or upload source.
 */
function isCompletedArrayKey(key:string) {
 return [COMPLETED_SESSIONS_KEY,CLOUD_COMPLETED_SESSIONS_KEY,PENDING_COMPLETED_SESSION_UPLOADS_KEY,RECENT_COMPLETED_SESSION_HANDOFF_KEY].some(base=>key===base||key.startsWith(base+":")) && !key.includes(":unparsed-recovery");
}
function hasInvalidSessionRows(raw:string) {
 try {const rows=JSON.parse(raw);return !Array.isArray(rows)||rows.some(row=>{try{normalizeSessionChecked(row);return false}catch{return true}})}catch{return true}
}
function archiveInvalidSessionBytes(storage:Storage,key:string,raw:string|null) {
 if(!raw)return true;
 const isCurrentKey=(key===CURRENT_SESSION_KEY||key.startsWith(CURRENT_SESSION_KEY+":"))&&!key.includes(":unparsed-recovery");
 let invalid=false;
 if(isCurrentKey){try{normalizeSessionChecked(JSON.parse(raw))}catch{invalid=true}}
 else if(isCompletedArrayKey(key))invalid=hasInvalidSessionRows(raw);
 if(!invalid)return true;
 const archiveKey=key+":unparsed-recovery";
 try {
  const old=storage.getItem(archiveKey);const snapshots:string[]=old?JSON.parse(old):[];
  if(!Array.isArray(snapshots)||snapshots.some(x=>typeof x!=="string"))return false;
  if(!snapshots.includes(raw)){snapshots.push(raw);const next=JSON.stringify(snapshots);storage.setItem(archiveKey,next);if(storage.getItem(archiveKey)!==next)return false;}
  return true;
 }catch{return false}
}
function preserveIncomingSessionRows(key:string,rows:QuizSession[]) {
 if(!isBrowser())return false;
 try {const raw=JSON.stringify(rows);return archiveInvalidSessionBytes(window.localStorage,key,raw)||archiveInvalidSessionBytes(window.sessionStorage,key,raw)}catch{return false}
}

function safeLocalStorageGetItem(key: string) {
  if (!isBrowser()) return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSetItem(key: string, value: string) {
  if (!isBrowser()) return;
  try {
    if(!archiveInvalidSessionBytes(window.localStorage,key,window.localStorage.getItem(key)))return false;
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    // Ignore storage write failures on restrictive browsers/private mode.
    return false;
  }
}

function safeLocalStorageRemoveItem(key: string) {
  if (!isBrowser()) return;
  try {
    if(!archiveInvalidSessionBytes(window.localStorage,key,window.localStorage.getItem(key)))return false;
    window.localStorage.removeItem(key);
    return true;
  } catch {
    // Ignore storage delete failures on restrictive browsers/private mode.
    return false;
  }
}

function safeSessionStorageGetItem(key: string) {
  if (!isBrowser()) return null;
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSessionStorageSetItem(key: string, value: string) {
  if (!isBrowser()) return;
  try {
    if(!archiveInvalidSessionBytes(window.sessionStorage,key,window.sessionStorage.getItem(key)))return false;
    window.sessionStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeSessionStorageRemoveItem(key: string) {
  if (!isBrowser()) return;
  try {
    if(!archiveInvalidSessionBytes(window.sessionStorage,key,window.sessionStorage.getItem(key)))return false;
    window.sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function getScopedKey(baseKey: string) {
  if (!isBrowser()) return `${baseKey}:${GUEST_USER_ID}`;
  const userId = safeLocalStorageGetItem(ACTIVE_USER_KEY) || GUEST_USER_ID;
  return `${baseKey}:${userId}`;
}

function getScopedKeyForUser(baseKey: string, userId: string) {
  return `${baseKey}:${userId || GUEST_USER_ID}`;
}

function getUserIdFromScopedStorageKey(key: string, baseKey: string) {
  if (key === baseKey) return GUEST_USER_ID;
  const prefix = `${baseKey}:`;
  return key.startsWith(prefix) ? key.slice(prefix.length) || GUEST_USER_ID : null;
}

function getCompletedStorageChangeFromKey(key: string | null): Omit<CompletedStorageSyncChange, "sourceId"> | null {
  if (!key) return null;

  const pendingUserId = getUserIdFromScopedStorageKey(
    key,
    PENDING_COMPLETED_SESSION_UPLOADS_KEY
  );
  if (pendingUserId) {
    return { userId: pendingUserId, sessions: true, pending: true, history: true };
  }

  const sessionUserId =
    getUserIdFromScopedStorageKey(key, COMPLETED_SESSIONS_KEY) ??
    getUserIdFromScopedStorageKey(key, CLOUD_COMPLETED_SESSIONS_KEY) ??
    getUserIdFromScopedStorageKey(key, RECENT_COMPLETED_SESSION_HANDOFF_KEY);
  if (sessionUserId) return { userId: sessionUserId, sessions: true, history: true };

  const historyUserId = getUserIdFromScopedStorageKey(key, COMPLETED_QUESTION_HISTORY_KEY);
  if (historyUserId) return { userId: historyUserId, history: true };

  const currentUserId = getUserIdFromScopedStorageKey(key, CURRENT_SESSION_KEY);
  if (currentUserId) return { userId: currentUserId, current: true };

  return null;
}

function invalidateCompletedStorageCaches(userId?: string) {
  if (!userId) {
    completedSessionsMemoryCache.clear();
    completedSessionIdMemoryCache.clear();
    completedQuestionHistoryMemoryCache.clear();
    return;
  }

  completedSessionsMemoryCache.delete(userId);
  completedSessionIdMemoryCache.delete(userId);
  completedQuestionHistoryMemoryCache.delete(userId);
}

function getCompletedSessionBroadcastPayload(sessions: QuizSession[]) {
  return sessions
    .filter((session) => Boolean(session.completedAt))
    .slice(-32)
    .map(compactSessionForStorage);
}

function getCompletedHistoryBroadcastPayload(entries: CompletedQuestionHistoryEntry[]) {
  return mergeCompletedQuestionHistoryEntries([], entries).slice(0, 120);
}

function applyExternalCompletedStoragePayload(change: CompletedStorageSyncChange) {
  if (!change.userId) return;

  if(!preserveIncomingSessionRows(getCloudCompletedSessionsScopedKeyForUser(change.userId),change.completedSessions??[]))return;
  const incomingSessions = normalizeCompletedSessionList(change.completedSessions ?? [],change.userId);
  if (incomingSessions.length > 0) {
    const existingSessions = loadCompletedSessionsForUser(change.userId);
    const mergedSessions = normalizeCompletedSessionList([
      ...existingSessions,
      ...incomingSessions
    ]);
    cacheCompletedSessionsForUser(change.userId, mergedSessions);

    const existingHistory = loadCompletedQuestionHistoryEntriesForUser(change.userId);
    const incomingHistory = buildCompletedQuestionHistoryEntriesFromSessions(normalizeCompletedSessionList(incomingSessions,change.userId));
    cacheCompletedQuestionHistoryForUser(
      change.userId,
      mergeCompletedQuestionHistoryEntries(existingHistory, incomingHistory)
    );
  }

  const incomingHistory = getCompletedHistoryBroadcastPayload(change.historyEntries ?? []);
  if (incomingHistory.length > 0) {
    const existingHistory = loadCompletedQuestionHistoryEntriesForUser(change.userId);
    cacheCompletedQuestionHistoryForUser(
      change.userId,
      mergeCompletedQuestionHistoryEntries(existingHistory, incomingHistory)
    );
  }
}

function dispatchCompletedStorageChange(change: Omit<CompletedStorageSyncChange, "sourceId">) {
  if (!isBrowser()) return;
  const userId = change.userId || getActiveStorageUser();

  if (change.sessions) {
    window.dispatchEvent(new CustomEvent("completed-sessions-change", { detail: { userId } }));
  }

  if (change.history) {
    window.dispatchEvent(new CustomEvent("completed-question-history-change", { detail: { userId } }));
  }

  if (change.current) {
    window.dispatchEvent(new CustomEvent("current-session-change", { detail: null }));
  }
}

function handleExternalCompletedStorageChange(change: CompletedStorageSyncChange) {
  if (!isBrowser() || change.sourceId === COMPLETED_STORAGE_SYNC_SOURCE_ID) return;
  if (change.resetHistory && change.userId) fullCloudCompletedSessionsMemory.delete(change.userId);
  // Pending queue updates must not evict memory-only completed sessions. This is
  // especially important in Safari when localStorage is full and the latest
  // cloud snapshot can only live in memory for the current tab.
  if (!change.pending) {
    invalidateCompletedStorageCaches(change.userId);
  }
  applyExternalCompletedStoragePayload(change);
  dispatchCompletedStorageChange(change);
  if (change.pending && change.userId) void hydrateCompletionJournalForUser(change.userId);
}

function getCompletedStorageSyncChannel() {
  if (!isBrowser() || typeof BroadcastChannel === "undefined") return null;
  if (completedStorageSyncChannel !== undefined) return completedStorageSyncChannel;

  try {
    completedStorageSyncChannel = new BroadcastChannel(COMPLETED_STORAGE_SYNC_CHANNEL);
    (completedStorageSyncChannel as BroadcastChannel & { unref?: () => void }).unref?.();
    completedStorageSyncChannel.onmessage = (event) => {
      const change = event.data as CompletedStorageSyncChange | undefined;
      if (!change || typeof change !== "object") return;
      handleExternalCompletedStorageChange(change);
    };
  } catch {
    completedStorageSyncChannel = null;
  }

  return completedStorageSyncChannel;
}

function installCompletedStorageCrossTabSync() {
  if (!isBrowser()) return;
  if (completedStorageSyncInstalled && completedStorageSyncInstalledWindow === window) return;
  completedStorageSyncInstalled = true;
  completedStorageSyncInstalledWindow = window;

  getCompletedStorageSyncChannel();
  window.addEventListener("storage", (event) => {
    const change = getCompletedStorageChangeFromKey(event.key);
    if (!change) return;
    if (!change.pending) {
      invalidateCompletedStorageCaches(change.userId);
    }
    dispatchCompletedStorageChange(change);
  });
}

function broadcastCompletedStorageChange(change: Omit<CompletedStorageSyncChange, "sourceId">) {
  if (!isBrowser()) return;
  installCompletedStorageCrossTabSync();
  const payload: CompletedStorageSyncChange = {
    sourceId: COMPLETED_STORAGE_SYNC_SOURCE_ID,
    ...change
  };

  try {
    getCompletedStorageSyncChannel()?.postMessage(payload);
  } catch {
    // BroadcastChannel is a freshness hint; local writes still remain durable.
  }
}

installCompletedStorageCrossTabSync();

function getCompletedHistorySourceUserIds(userId: string) {
  const targetUserId = userId || getActiveStorageUser();
  const sourceUserIds = [targetUserId];

  if (targetUserId !== GUEST_USER_ID) {
    sourceUserIds.push(GUEST_USER_ID);
  }

  return Array.from(new Set(sourceUserIds));
}

export function freeLocalStorageSpaceForAuth() {
  if (!isBrowser()) return 0;

  const removableBaseKeys = [
    CLOUD_COMPLETED_SESSIONS_KEY
  ] as const;
  const activeUserId = safeLocalStorageGetItem(ACTIVE_USER_KEY) || GUEST_USER_ID;
  const removableKeys = new Set<string>();

  for (const baseKey of removableBaseKeys) {
    removableKeys.add(baseKey);
    removableKeys.add(getScopedKeyForUser(baseKey, activeUserId));
    removableKeys.add(getScopedKeyForUser(baseKey, GUEST_USER_ID));
  }

  const existingKeys: string[] = [];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key) existingKeys.push(key);
    }
  } catch {
    return 0;
  }

  let removedCount = 0;
  for (const key of existingKeys) {
    const canRemove =
      removableKeys.has(key) ||
      removableBaseKeys.some((baseKey) => key.startsWith(`${baseKey}:`));
    if (canRemove && safeLocalStorageRemoveItem(key)) {
      removedCount += 1;
    }
  }

  return removedCount;
}

export function getCanonicalSessionId(sessionId: string) {
  return sessionId.replace(/^user-[^:]+:/, "");
}

function sessionDedupeKey(session: QuizSession) {
  return getCanonicalSessionId(session.id);
}

function buildCompletedSessionIdSet(sessions: QuizSession[]) {
  return new Set(
    sessions
      .filter((session) => Boolean(session.completedAt))
      .map((session) => getCanonicalSessionId(session.id))
  );
}

function cacheCompletedSessionsForUser(userId: string, sessions: QuizSession[]) {
  sessions=normalizeCompletedSessionList(sessions,userId);
  completedSessionsMemoryCache.set(userId, sessions);
  completedSessionIdMemoryCache.set(userId, buildCompletedSessionIdSet(sessions));
}

function cacheCompletedQuestionHistoryForUser(userId: string, entries: CompletedQuestionHistoryEntry[]) {
  completedQuestionHistoryMemoryCache.set(userId, entries);
}

function getCompletedQuestionHistoryScopedKeyForUser(userId: string) {
  return getScopedKeyForUser(COMPLETED_QUESTION_HISTORY_KEY, userId);
}

function getCloudCompletedSessionsScopedKeyForUser(userId: string) {
  return getScopedKeyForUser(CLOUD_COMPLETED_SESSIONS_KEY, userId);
}

function getRecentCompletedSessionHandoffScopedKeyForUser(userId: string) {
  return getScopedKeyForUser(RECENT_COMPLETED_SESSION_HANDOFF_KEY, userId);
}

/** Older versions wrote the same accepted terminal as two full JSON objects.
 * Retain the authoritative :accepted fence (also read first by older tabs).
 * Reclaim only exact duplicate bytes for this owner and a validated terminal;
 * never discard a distinct proposal, active fence, recovery archive or pending exam.
 */
function reclaimDuplicateAcceptedFences(userId: string) {
  if (!isBrowser() || userId === GUEST_USER_ID) return;
  const prefix = getScopedKeyForUser("quiz-reconciliation-fence", userId) + ":";
  let keys: string[] = [];
  try {
    keys = Array.from({ length: window.localStorage.length }, (_, index) =>
      window.localStorage.key(index) ?? ""
    );
  } catch {
    return;
  }
  for (const acceptedKey of keys) {
    if (!acceptedKey.startsWith(prefix) || !acceptedKey.endsWith(":accepted")) continue;
    const duplicateKey = acceptedKey.slice(0, -":accepted".length);
    const raw = safeLocalStorageGetItem(acceptedKey);
    if (!raw || safeLocalStorageGetItem(duplicateKey) !== raw) continue;
    try {
      const terminal = normalizeSessionChecked(JSON.parse(raw));
      if (
        !isAcceptedCompletion(terminal) ||
        !terminal.id.startsWith(`user-${userId}:`) ||
        reconciliationFenceKey(userId, terminal.id) !== duplicateKey
      ) continue;
      // A concurrent old tab may have changed either key while we decoded.
      if (safeLocalStorageGetItem(acceptedKey) === raw && safeLocalStorageGetItem(duplicateKey) === raw) {
        safeLocalStorageRemoveItem(duplicateKey);
      }
    } catch {
      // Corrupt or unrecognized copies are not eligible for reclamation.
    }
  }
}

function writeCriticalLocalStorage(userId: string, key: string, payload: string) {
  if (safeLocalStorageSetItem(key, payload)) return true;
  reclaimDuplicateAcceptedFences(userId);
  return Boolean(safeLocalStorageSetItem(key, payload));
}

function persistCriticalCompletedSessionPayload(userId: string, key: string, payload: string) {
  if (writeCriticalLocalStorage(userId, key, payload)) {
    safeSessionStorageRemoveItem(key);
    return true;
  }

  // The cloud cache is replaceable. Pending/handoff records are not, so free it
  // before falling back to tab-scoped sessionStorage.
  const cloudCacheKey = getCloudCompletedSessionsScopedKeyForUser(userId);
  if (cloudCacheKey !== key && safeLocalStorageGetItem(cloudCacheKey)) {
    safeLocalStorageRemoveItem(cloudCacheKey);
    if (writeCriticalLocalStorage(userId, key, payload)) {
      safeSessionStorageRemoveItem(key);
      return true;
    }
  }

  return Boolean(safeSessionStorageSetItem(key, payload));
}

function tryPersistJsonToLocalStorageWithSessionFallback(key: string, value: string) {
  if (safeLocalStorageSetItem(key, value)) {
    safeSessionStorageRemoveItem(key);
    return true;
  }

  return Boolean(safeSessionStorageSetItem(key, value));
}

function normalizeCompletedQuestionHistoryEntry(entry: unknown): CompletedQuestionHistoryEntry | null {
  if (!entry || typeof entry !== "object") return null;
  const raw = entry as Partial<CompletedQuestionHistoryEntry>;
  const questionId = typeof raw.questionId === "string" ? raw.questionId.trim() : "";
  const latestSelectedAnswer =
    typeof raw.latestSelectedAnswer === "string" ? raw.latestSelectedAnswer.trim().toUpperCase() : "";
  const latestCorrectAnswer =
    typeof raw.latestCorrectAnswer === "string" ? raw.latestCorrectAnswer.trim().toUpperCase() : "";

  if (!questionId || !isOptionKey(latestSelectedAnswer) || !isOptionKey(latestCorrectAnswer)) {
    return null;
  }

  const correct = Math.max(0, Math.floor(Number(raw.correct) || 0));
  const wrong = Math.max(0, Math.floor(Number(raw.wrong) || 0));
  const lowConfidence = Math.max(0, Math.floor(Number(raw.lowConfidence) || 0));
  const overconfidence = Math.max(0, Math.floor(Number(raw.overconfidence) || 0));
  const attempts = Math.max(
    1,
    Math.floor(Number(raw.attempts) || 1),
    correct + wrong,
    lowConfidence,
    overconfidence
  );

  return {
    questionId,
    attempts,
    correct: Math.min(correct, attempts),
    wrong: Math.min(wrong, attempts),
    lowConfidence: Math.min(lowConfidence, attempts),
    overconfidence: Math.min(overconfidence, attempts),
    lastAttemptedAt:
      typeof raw.lastAttemptedAt === "string" && raw.lastAttemptedAt.trim()
        ? raw.lastAttemptedAt
        : new Date(0).toISOString(),
    lastAttemptCorrect: Boolean(raw.lastAttemptCorrect),
    latestErrorType: normalizeErrorType(raw.latestErrorType),
    latestSelectedAnswer,
    latestCorrectAnswer,
    latestConfidence: normalizeConfidenceLevel(raw.latestConfidence)
  };
}

function mergeAttemptIntoCompletedQuestionHistory(
  history: Map<string, CompletedQuestionHistoryEntry>,
  attempt: QuizSession["attempts"][number]
) {
  const existing = history.get(attempt.questionId);
  const base: CompletedQuestionHistoryEntry =
    existing ?? {
      questionId: attempt.questionId,
      attempts: 0,
      correct: 0,
      wrong: 0,
      lowConfidence: 0,
      overconfidence: 0,
      lastAttemptedAt: attempt.answeredAt,
      lastAttemptCorrect: attempt.isCorrect,
      latestErrorType: attempt.errorType,
      latestSelectedAnswer: attempt.selectedAnswer,
      latestCorrectAnswer: attempt.correctAnswer,
      latestConfidence: attempt.confidence
    };

  base.attempts += 1;
  base.correct += attempt.isCorrect ? 1 : 0;
  base.wrong += attempt.isCorrect ? 0 : 1;
  base.lowConfidence += attempt.confidence <= 2 ? 1 : 0;
  base.overconfidence += !attempt.isCorrect && attempt.confidence >= 4 ? 1 : 0;

  if (!base.lastAttemptedAt || attempt.answeredAt >= base.lastAttemptedAt) {
    base.lastAttemptedAt = attempt.answeredAt;
    base.lastAttemptCorrect = attempt.isCorrect;
    base.latestErrorType = attempt.errorType;
    base.latestSelectedAnswer = attempt.selectedAnswer;
    base.latestCorrectAnswer = attempt.correctAnswer;
    base.latestConfidence = attempt.confidence;
  }

  history.set(attempt.questionId, base);
}

function isPublishedCompletion(s:Partial<QuizSession>){return !(s.answerEdits&&s.id?.startsWith('user-'))||isAcceptedCompletion(s as QuizSession);}

export function buildCompletedQuestionHistoryEntriesFromSessions(
  sessions: (Pick<QuizSession, "attempts"> & Partial<QuizSession>)[]
) {
  const history = new Map<string, CompletedQuestionHistoryEntry>();

  for (const session of sessions) {
    if(!isPublishedCompletion(session))continue;
    for (const attempt of session.attempts ?? []) {
      mergeAttemptIntoCompletedQuestionHistory(history, attempt);
    }
  }

  return Array.from(history.values()).sort((left, right) =>
    right.lastAttemptedAt.localeCompare(left.lastAttemptedAt)
  );
}

export function mergeCompletedQuestionHistoryEntries(
  existing: CompletedQuestionHistoryEntry[],
  next: CompletedQuestionHistoryEntry[]
) {
  const merged = new Map(existing.map((entry) => [entry.questionId, { ...entry }] as const));

  for (const entry of next) {
    const current = merged.get(entry.questionId);
    if (!current) {
      merged.set(entry.questionId, { ...entry });
      continue;
    }

    const shouldPreferRegradedEntry =
      hasAnswerKeyRevision(entry.questionId) &&
      entry.attempts === current.attempts &&
      entry.lastAttemptedAt >= current.lastAttemptedAt;
    const aggregateSource =
      entry.attempts > current.attempts || shouldPreferRegradedEntry ? entry : current;
    const latestSource =
      entry.lastAttemptedAt >= current.lastAttemptedAt ? entry : current;

    merged.set(entry.questionId, {
      questionId: entry.questionId,
      attempts: aggregateSource.attempts,
      correct: aggregateSource.correct,
      wrong: aggregateSource.wrong,
      lowConfidence: aggregateSource.lowConfidence,
      overconfidence: aggregateSource.overconfidence,
      lastAttemptedAt: latestSource.lastAttemptedAt,
      lastAttemptCorrect: latestSource.lastAttemptCorrect,
      latestErrorType: latestSource.latestErrorType,
      latestSelectedAnswer: latestSource.latestSelectedAnswer,
      latestCorrectAnswer: latestSource.latestCorrectAnswer,
      latestConfidence: latestSource.latestConfidence
    });
  }

  return Array.from(merged.values()).sort((left, right) =>
    right.lastAttemptedAt.localeCompare(left.lastAttemptedAt)
  );
}

export function saveCompletedQuestionHistoryEntriesForUser(
  userId: string,
  entries: CompletedQuestionHistoryEntry[]
) {
  if (!isBrowser()) return false;
  const normalized = entries
    .map(normalizeCompletedQuestionHistoryEntry)
    .filter((entry): entry is CompletedQuestionHistoryEntry => Boolean(entry));

  const scopedKey = getCompletedQuestionHistoryScopedKeyForUser(userId);
  const serialized = JSON.stringify(normalized);
  const changed = safeLocalStorageGetItem(scopedKey) !== serialized;

  cacheCompletedQuestionHistoryForUser(userId, normalized);
  const didPersist = tryPersistJsonToLocalStorageWithSessionFallback(scopedKey, serialized);

  if (changed && userId === getActiveStorageUser()) {
    window.dispatchEvent(
      new CustomEvent("completed-question-history-change", { detail: { userId } })
    );
  }

  if (changed) {
    broadcastCompletedStorageChange({
      userId,
      history: true,
      historyEntries: getCompletedHistoryBroadcastPayload(normalized)
    });
  }

  return didPersist;
}

export function mergeCompletedQuestionHistoryEntriesForUser(
  userId: string,
  entries: CompletedQuestionHistoryEntry[]
) {
  return saveCompletedQuestionHistoryEntriesForUser(
    userId,
    mergeCompletedQuestionHistoryEntries(loadCompletedQuestionHistoryEntriesForUser(userId), entries)
  );
}

export function loadCompletedQuestionHistoryEntriesForUser(userId = getActiveStorageUser()) {
  if (!isBrowser()) return [] as CompletedQuestionHistoryEntry[];
  const cached = completedQuestionHistoryMemoryCache.get(userId);
  if (cached) return cached;

  const rawValues = [
    safeLocalStorageGetItem(getCompletedQuestionHistoryScopedKeyForUser(userId)) ??
      null,
    safeSessionStorageGetItem(getCompletedQuestionHistoryScopedKeyForUser(userId)) ?? null,
    userId === GUEST_USER_ID ? safeLocalStorageGetItem(COMPLETED_QUESTION_HISTORY_KEY) : null,
    userId === GUEST_USER_ID ? safeSessionStorageGetItem(COMPLETED_QUESTION_HISTORY_KEY) : null
  ].filter((raw): raw is string => Boolean(raw));

  if (rawValues.length === 0) {
    cacheCompletedQuestionHistoryForUser(userId, []);
    return [];
  }

  const entries = rawValues.flatMap((raw) => {
    try {
      const parsed = JSON.parse(raw) as unknown[];
      return parsed
        .map(normalizeCompletedQuestionHistoryEntry)
        .filter((entry): entry is CompletedQuestionHistoryEntry => Boolean(entry));
    } catch {
      return [] as CompletedQuestionHistoryEntry[];
    }
  });

  if (entries.length === 0) {
    cacheCompletedQuestionHistoryForUser(userId, []);
    return [];
  }

  const normalized = mergeCompletedQuestionHistoryEntries([], entries);
  cacheCompletedQuestionHistoryForUser(userId, normalized);
  return normalized;
}

export function mergeCompletedQuestionHistoryFromSessionsForUser(
  userId: string,
  sessions: Pick<QuizSession, "attempts">[]
) {
  const existing = loadCompletedQuestionHistoryEntriesForUser(userId);
  const next = buildCompletedQuestionHistoryEntriesFromSessions(sessions.filter(s=>!(s as QuizSession).id || Boolean(applyReconciliationFence(s as QuizSession,userId).completedAt)));
  return saveCompletedQuestionHistoryEntriesForUser(
    userId,
    mergeCompletedQuestionHistoryEntries(existing, next)
  );
}

function buildSyntheticAttemptsFromQuestionHistory(entries: CompletedQuestionHistoryEntry[]) {
  const syntheticAttempts: QuizSession["attempts"] = [];
  const epoch = new Date(0).toISOString();

  for (const entry of entries) {
    let wrongLowConfidence = Math.min(entry.wrong, entry.lowConfidence);
    let wrongOverconfidence = Math.min(
      Math.max(0, entry.wrong - wrongLowConfidence),
      entry.overconfidence
    );
    let wrongRegular = Math.max(0, entry.wrong - wrongLowConfidence - wrongOverconfidence);
    let correctLowConfidence = Math.min(
      entry.correct,
      Math.max(0, entry.lowConfidence - wrongLowConfidence)
    );
    let correctRegular = Math.max(0, entry.correct - correctLowConfidence);
    const latestBucket = entry.lastAttemptCorrect
      ? entry.latestConfidence <= 2
        ? "correctLowConfidence"
        : "correctRegular"
      : entry.latestConfidence <= 2
        ? "wrongLowConfidence"
        : entry.latestConfidence >= 4
          ? "wrongOverconfidence"
          : "wrongRegular";

    if (latestBucket === "correctLowConfidence" && correctLowConfidence > 0) correctLowConfidence -= 1;
    if (latestBucket === "correctRegular" && correctRegular > 0) correctRegular -= 1;
    if (latestBucket === "wrongLowConfidence" && wrongLowConfidence > 0) wrongLowConfidence -= 1;
    if (latestBucket === "wrongOverconfidence" && wrongOverconfidence > 0) wrongOverconfidence -= 1;
    if (latestBucket === "wrongRegular" && wrongRegular > 0) wrongRegular -= 1;

    const pushAttempt = (
      count: number,
      isCorrect: boolean,
      confidence: ConfidenceLevel,
      answeredAt = epoch
    ) => {
      for (let index = 0; index < count; index += 1) {
        syntheticAttempts.push({
          questionId: entry.questionId,
          selectedAnswer: entry.latestSelectedAnswer,
          correctAnswer: entry.latestCorrectAnswer,
          isCorrect,
          confidence,
          errorType: isCorrect ? undefined : entry.latestErrorType,
          answeredAt
        });
      }
    };

    pushAttempt(wrongLowConfidence, false, 2);
    pushAttempt(wrongOverconfidence, false, 4);
    pushAttempt(wrongRegular, false, 3);
    pushAttempt(correctLowConfidence, true, 2);
    pushAttempt(correctRegular, true, 4);

    if (entry.attempts > 0) {
      syntheticAttempts.push({
        questionId: entry.questionId,
        selectedAnswer: entry.latestSelectedAnswer,
        correctAnswer: entry.latestCorrectAnswer,
        isCorrect: entry.lastAttemptCorrect,
        confidence: entry.latestConfidence,
        errorType: entry.lastAttemptCorrect ? undefined : entry.latestErrorType,
        answeredAt: entry.lastAttemptedAt
      });
    }
  }

  return syntheticAttempts;
}

/**
 * Aggregate history intentionally synthesizes undated attempts for older
 * statistics. Spaced retrieval must use real timestamps instead. Keep the
 * same owner, recovery and completion guards and use one latest observation
 * for questions whose original dated attempts are no longer present.
 */
export function loadCompletedHistorySessionsForUser(
  userId = getActiveStorageUser(),
  options: { adaptiveTimeline?: boolean } = {}
) {
  const sourceUserIds = getCompletedHistorySourceUserIds(userId);
  const historyEntries = mergeCompletedQuestionHistoryEntries(
    [],
    sourceUserIds.flatMap((sourceUserId) =>
      loadCompletedQuestionHistoryEntriesForUser(sourceUserId)
    )
  );
  const shouldUseTailRecovery =
    sourceUserIds.some(
      (sourceUserId) =>
        getCompletedSessionsStorageLengthForUser(sourceUserId) >
        COMPLETED_SESSIONS_UPLOAD_RECOVERY_READ_LIMIT
    );
  const localSessions = sourceUserIds.flatMap((sourceUserId) =>
    shouldUseTailRecovery
      ? loadRecentLocalCompletedSessionsForUploadForUser(
          sourceUserId,
          COMPLETED_SESSIONS_RECENT_RECOVERY_LIMIT
        )
      : loadCompletedSessionsForUser(sourceUserId)
  );
  const sourceSessions = [
    ...localSessions,
    ...sourceUserIds.flatMap((sourceUserId) => loadCloudCompletedSessionsForUser(sourceUserId)),
    ...sourceUserIds.flatMap((sourceUserId) =>
      loadPendingCompletedSessionUploadsForUser(sourceUserId)
    )
  ];
  const sessionDerivedEntries = buildCompletedQuestionHistoryEntriesFromSessions(sourceSessions);
  const mergedEntries = mergeCompletedQuestionHistoryEntries(historyEntries, sessionDerivedEntries);

  if (mergedEntries.length > 0) {
    if (JSON.stringify(mergedEntries) !== JSON.stringify(historyEntries)) {
      saveCompletedQuestionHistoryEntriesForUser(userId, mergedEntries);
    }
    if (options.adaptiveTimeline) {
      const datedSessions = sourceSessions.filter(isPublishedCompletion);
      const latestActual = new Map<string, string>();
      for (const session of datedSessions) {
        for (const attempt of session.attempts ?? []) {
          if (!attempt.answeredAt || !Number.isFinite(Date.parse(attempt.answeredAt))) continue;
          if ((latestActual.get(attempt.questionId) ?? "") < attempt.answeredAt) {
            latestActual.set(attempt.questionId, attempt.answeredAt);
          }
        }
      }
      const summaryOnly = mergedEntries
        .filter((entry) => (latestActual.get(entry.questionId) ?? "") < entry.lastAttemptedAt)
        .map((entry): QuizSession["attempts"][number] => ({
          questionId: entry.questionId,
          selectedAnswer: entry.latestSelectedAnswer,
          correctAnswer: entry.latestCorrectAnswer,
          isCorrect: entry.lastAttemptCorrect,
          confidence: entry.latestConfidence,
          errorType: entry.latestErrorType,
          answeredAt: entry.lastAttemptedAt
        }));
      // A fallback latest observation can schedule a review, but cannot prove a
      // confident spaced-success streak; its original session context is unknown.
      return [...datedSessions, ...(summaryOnly.length ? [{ attempts: summaryOnly, aggregateOnly: true as const }] : [])];
    }
    return [{ attempts: buildSyntheticAttemptsFromQuestionHistory(mergedEntries) }];
  }

  if (shouldUseTailRecovery) {
    return sourceUserIds.flatMap((sourceUserId) =>
      loadRecentLocalCompletedSessionsForUploadForUser(
        sourceUserId,
        COMPLETED_SESSIONS_RECENT_RECOVERY_LIMIT
      )
    );
  }

  return sourceUserIds.flatMap((sourceUserId) => loadCompletedSessionsForUser(sourceUserId));
}

function getLegacyOrScopedRaw(baseKey: string) {
  if (!isBrowser()) return null;
  const scopedKey = getScopedKey(baseKey);
  const scopedValue = safeLocalStorageGetItem(scopedKey);
  if (scopedValue) return scopedValue;

  const legacyValue = safeLocalStorageGetItem(baseKey);
  if (legacyValue) {
    safeLocalStorageSetItem(scopedKey, legacyValue);
    return legacyValue;
  }

  return null;
}

function normalizeErrorType(errorType?: string): ErrorType | undefined {
  switch (errorType) {
    case "不懂":
      return "完全沒印象";
    case "看錯題幹":
    case "粗心":
      return "看錯題目 / 粗心";
    case "背錯":
    case "兩選項猶豫":
    case "忘記了":
    case "沒學過":
    case "完全沒印象":
    case "看錯題目 / 粗心":
      return errorType;
    default:
      return undefined;
  }
}

function normalizeConfidenceLevel(value: unknown): ConfidenceLevel {
  return value === 1 || value === 2 || value === 3 || value === 4 || value === 5 ? value : 4;
}

function isOptionKey(value: unknown): value is OptionKey {
  return value === "A" || value === "B" || value === "C" || value === "D" || value === "E";
}

function normalizeOptionKeys(value: unknown): OptionKey[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const options = Array.from(
    new Set(
      value
        .map((item) => (typeof item === "string" ? item.trim().toUpperCase() : ""))
        .filter((item): item is OptionKey => isOptionKey(item))
    )
  );
  return options.length > 0 ? options : undefined;
}

function normalizeOptionEliminationMap(value: unknown): QuizSession["optionEliminationMap"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([questionId, options]) => {
      const normalizedOptions = normalizeOptionKeys(options);
      return questionId.trim() && normalizedOptions ? [questionId.trim(), normalizedOptions] as const : null;
    })
    .filter((entry): entry is readonly [string, OptionKey[]] => Boolean(entry));

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeStoredQuestion(question: unknown): Question | null {
  if (!question || typeof question !== "object") return null;

  const raw = question as Partial<Question> & {
    options?: Partial<Record<OptionKey, unknown>>;
    acceptedAnswers?: unknown[];
  };

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const subject = typeof raw.subject === "string" ? raw.subject.trim() : "";
  const chapter = typeof raw.chapter === "string" ? raw.chapter.trim() : "";
  const section = typeof raw.section === "string" ? raw.section.trim() : "";
  const stem = typeof raw.stem === "string" ? raw.stem.trim() : "";
  const explanation = typeof raw.explanation === "string" ? raw.explanation.trim() : "";
  const testedConcept = typeof raw.testedConcept === "string" ? raw.testedConcept.trim() : "";
  const answer = typeof raw.answer === "string" ? raw.answer.trim().toUpperCase() : "";
  const options = (raw.options ?? {}) as Record<string, unknown>;
  const optionA = typeof options.A === "string" ? options.A.trim() : "";
  const optionB = typeof options.B === "string" ? options.B.trim() : "";
  const optionC = typeof options.C === "string" ? options.C.trim() : "";
  const optionD = typeof options.D === "string" ? options.D.trim() : "";
  const optionE = typeof options.E === "string" && options.E.trim() ? options.E.trim() : undefined;

  if (
    !id ||
    !subject ||
    !chapter ||
    !section ||
    !stem ||
    !explanation ||
    !testedConcept ||
    !isOptionKey(answer) ||
    !optionA ||
    !optionB ||
    !optionC ||
    !optionD
  ) {
    return null;
  }

  const acceptedAnswers = Array.isArray(raw.acceptedAnswers)
    ? raw.acceptedAnswers
        .map((value) => String(value).trim().toUpperCase())
        .filter((value): value is OptionKey => isOptionKey(value))
    : undefined;

  return {
    ...raw,
    id,
    subject: subject as Question["subject"],
    chapter,
    section,
    stem,
    explanation,
    testedConcept,
    answer,
    options: {
      A: optionA,
      B: optionB,
      C: optionC,
      D: optionD,
      E: optionE
    },
    acceptedAnswers: acceptedAnswers && acceptedAnswers.length > 0 ? acceptedAnswers : undefined,
    answerCreditType:
      raw.answerCreditType === "all_credit"
        ? "all_credit"
        : raw.answerCreditType === "multiple_accepted" || raw.answerCreditType === "multiple_answers"
          ? "multiple_accepted"
          : "standard"
  };
}

function normalizeStoredAttempt(attempt: unknown) {
  if (!attempt || typeof attempt !== "object") return null;
  const raw = attempt as Partial<QuizSession["attempts"][number]>;
  const questionId = typeof raw.questionId === "string" ? raw.questionId.trim() : "";
  const selectedAnswer = typeof raw.selectedAnswer === "string" ? raw.selectedAnswer.trim().toUpperCase() : "";
  const correctAnswer = typeof raw.correctAnswer === "string" ? raw.correctAnswer.trim().toUpperCase() : "";
  const answeredAt = typeof raw.answeredAt === "string" && raw.answeredAt.trim()
    ? raw.answeredAt
    : new Date(0).toISOString();

  if (!questionId || !isOptionKey(selectedAnswer) || !isOptionKey(correctAnswer)) {
    return null;
  }

  return {
    questionId,
    selectedAnswer,
    correctAnswer,
    isCorrect: Boolean(raw.isCorrect),
    confidence: normalizeConfidenceLevel(raw.confidence),
    errorType: normalizeErrorType(raw.errorType),
    eliminatedOptions: normalizeOptionKeys(raw.eliminatedOptions),
    answeredAt
  };
}

function normalizeSession(session: QuizSession): QuizSession {
  const acceptedBefore=isAcceptedCompletion(session);
  const normalizedAttempts = Array.isArray(session.attempts)
    ? session.attempts
        .map(normalizeStoredAttempt)
        .filter((attempt): attempt is NonNullable<ReturnType<typeof normalizeStoredAttempt>> => Boolean(attempt))
    : [];

  const normalized=syncAnswerEditGrades(regradeSessionForCurrentAnswerKey(materializeAnswerEdits(materializeExamSession({
    ...session,
    subject: typeof session.subject === "string" && session.subject.trim()
      ? session.subject
      : "解剖學",
    startedAt:
      typeof session.startedAt === "string" && session.startedAt.trim()
        ? session.startedAt
        : new Date(0).toISOString(),
    completedAt:
      typeof session.completedAt === "string" && session.completedAt.trim()
        ? session.completedAt
        : undefined,
    questionOrder: Array.isArray(session.questionOrder)
      ? session.questionOrder.filter((questionId): questionId is string => typeof questionId === "string" && questionId.trim().length > 0)
      : [],
    generatedQuestions: (session.generatedQuestions ?? [])
      .map(normalizeStoredQuestion)
      .filter((question): question is Question => Boolean(question)),
    optionEliminationMap: normalizeOptionEliminationMap(session.optionEliminationMap),
    examQuestionFlags: session.examQuestionFlags ? normalizedExamFlags(session) : undefined,
    simulationElapsedSeconds:
      typeof session.simulationElapsedSeconds === "number" &&
      Number.isFinite(session.simulationElapsedSeconds) &&
      session.simulationElapsedSeconds > 0
        ? Math.floor(session.simulationElapsedSeconds)
        : undefined,
    simulationTimerDurationSeconds:
      typeof session.simulationTimerDurationSeconds === "number" &&
      Number.isFinite(session.simulationTimerDurationSeconds) &&
      session.simulationTimerDurationSeconds > 0
        ? Math.floor(session.simulationTimerDurationSeconds)
        : undefined,
    currentQuestionIndex:
      typeof session.currentQuestionIndex === "number" && session.currentQuestionIndex >= 0
        ? session.currentQuestionIndex
        : 0,
    attempts: normalizedAttempts
  }))));
  return acceptedBefore?acceptCanonicalCompletion(normalized):normalized;
}

function normalizeSessionChecked(value:unknown):QuizSession {
 if(!value||typeof value!=="object"||Array.isArray(value)||typeof (value as QuizSession).id!=="string"||!(value as QuizSession).id.trim())throw Error("INVALID_SESSION_ROW");
 return normalizeSession(value as QuizSession);
}
export function normalizeSessions(sessions: QuizSession[]) {
 if(!Array.isArray(sessions))return [];
 return sessions.flatMap(session=>{try{return [normalizeSessionChecked(session)]}catch{return []}});
}

function mergeSessionQuestionIds(
  primary: string[] | undefined,
  secondary: string[] | undefined
) {
  return Array.from(
    new Set(
      [...(primary ?? []), ...(secondary ?? [])].filter(
        (questionId) => typeof questionId === "string" && questionId.trim().length > 0
      )
    )
  );
}

function mergeSessionQuestions(
  primary: Question[] | undefined,
  secondary: Question[] | undefined
) {
  const merged = new Map<string, Question>();
  for (const question of [...(secondary ?? []), ...(primary ?? [])]) {
    merged.set(question.id, question);
  }
  return Array.from(merged.values());
}

function mergeAttemptCopies(
  primary: QuizSession["attempts"][number],
  secondary: QuizSession["attempts"][number]
) {
  const primaryIsNewer = primary.answeredAt >= secondary.answeredAt;
  const newer = primaryIsNewer ? primary : secondary;
  const older = primaryIsNewer ? secondary : primary;
  const eliminatedOptions = normalizeOptionKeys([
    ...(older.eliminatedOptions ?? []),
    ...(newer.eliminatedOptions ?? [])
  ]);

  return {
    ...older,
    ...newer,
    eliminatedOptions
  };
}

function mergeSessionAttempts(
  primary: QuizSession["attempts"],
  secondary: QuizSession["attempts"]
) {
  const order = mergeSessionQuestionIds(
    primary.map((attempt) => attempt.questionId),
    secondary.map((attempt) => attempt.questionId)
  );
  const merged = new Map<string, QuizSession["attempts"][number]>();

  for (const attempt of [...secondary, ...primary]) {
    const current = merged.get(attempt.questionId);
    merged.set(
      attempt.questionId,
      current ? mergeAttemptCopies(attempt, current) : attempt
    );
  }

  return order
    .map((questionId) => merged.get(questionId))
    .filter(
      (attempt): attempt is QuizSession["attempts"][number] => Boolean(attempt)
    );
}

function mergeSessionOptionEliminationMaps(
  primary: QuizSession["optionEliminationMap"],
  secondary: QuizSession["optionEliminationMap"]
) {
  const questionIds = new Set([
    ...Object.keys(secondary ?? {}),
    ...Object.keys(primary ?? {})
  ]);
  const merged: NonNullable<QuizSession["optionEliminationMap"]> = {};

  for (const questionId of questionIds) {
    const options = normalizeOptionKeys([
      ...(secondary?.[questionId] ?? []),
      ...(primary?.[questionId] ?? [])
    ]);
    if (options) merged[questionId] = options;
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function getSessionQuestionCoverage(session: QuizSession) {
  return new Set([
    ...(session.questionOrder ?? []),
    ...session.attempts.map((attempt) => attempt.questionId),
    ...(session.generatedQuestions ?? []).map((question) => question.id),
    ...(session.settings?.customQuestionIds ?? []),
    ...(session.settings?.customQuestionPayload ?? []).map((question) => question.id)
  ]).size;
}

function getSessionFreshness(session: QuizSession) {
  return [
    session.startedAt,
    session.completedAt,
    ...session.attempts.map((attempt) => attempt.answeredAt)
  ]
    .filter(Boolean)
    .sort()
    .at(-1) ?? session.startedAt;
}

function getSessionLatestActivity(session: QuizSession) {
  return getSessionFreshness(session);
}

function isSessionMoreComplete(candidate: QuizSession, current: QuizSession) {
  if (Boolean(candidate.completedAt) !== Boolean(current.completedAt)) {
    return Boolean(candidate.completedAt);
  }
  if (candidate.attempts.length !== current.attempts.length) {
    return candidate.attempts.length > current.attempts.length;
  }

  const candidateCoverage = getSessionQuestionCoverage(candidate);
  const currentCoverage = getSessionQuestionCoverage(current);
  if (candidateCoverage !== currentCoverage) {
    return candidateCoverage > currentCoverage;
  }

  return getSessionFreshness(candidate) >= getSessionFreshness(current);
}

function mergeDuplicateSessions(primary: QuizSession, secondary: QuizSession) {
  const primaryFreshness = getSessionFreshness(primary);
  const secondaryFreshness = getSessionFreshness(secondary);
  const freshest = primaryFreshness >= secondaryFreshness ? primary : secondary;
  const questionOrder = mergeSessionQuestionIds(
    primary.questionOrder,
    secondary.questionOrder
  );
  const generatedQuestions = mergeSessionQuestions(
    primary.generatedQuestions,
    secondary.generatedQuestions
  );
  const customQuestionIds = mergeSessionQuestionIds(
    primary.settings?.customQuestionIds,
    secondary.settings?.customQuestionIds
  );
  const customQuestionPayload = mergeSessionQuestions(
    primary.settings?.customQuestionPayload,
    secondary.settings?.customQuestionPayload
  );
  const scoreRevisions = Array.from(
    new Map(
      [...(secondary.scoreRevisions ?? []), ...(primary.scoreRevisions ?? [])].map(
        (revision) => [revision.revisionId, revision] as const
      )
    ).values()
  );
  const baseSettings = primary.settings ?? secondary.settings;
  const settings = baseSettings
    ? {
        ...(secondary.settings ?? {}),
        ...(primary.settings ?? {}),
        mode: baseSettings.mode,
        questionCount: Math.max(
          primary.settings?.questionCount ?? 0,
          secondary.settings?.questionCount ?? 0,
          questionOrder.length
        ),
        customQuestionIds:
          customQuestionIds.length > 0 ? customQuestionIds : undefined,
        customQuestionPayload:
          customQuestionPayload.length > 0 ? customQuestionPayload : undefined
      }
    : undefined;

  return {
    ...secondary,
    ...primary,
    completedAt:
      primary.completedAt && secondary.completedAt
        ? primary.completedAt >= secondary.completedAt
          ? primary.completedAt
          : secondary.completedAt
        : primary.completedAt ?? secondary.completedAt,
    settings,
    questionOrder: questionOrder.length > 0 ? questionOrder : undefined,
    generatedQuestions:
      generatedQuestions.length > 0 ? generatedQuestions : undefined,
    examQuestionFlags: primary.id===secondary.id && (primary.examQuestionFlags||secondary.examQuestionFlags)?mergeExamFlags(primary,secondary):primary.examQuestionFlags,
    optionEliminationMap: mergeSessionOptionEliminationMaps(
      primary.optionEliminationMap,
      secondary.optionEliminationMap
    ),
    simulationElapsedSeconds: Math.max(
      primary.simulationElapsedSeconds ?? 0,
      secondary.simulationElapsedSeconds ?? 0
    ) || undefined,
    simulationTimerDurationSeconds: Math.max(
      primary.simulationTimerDurationSeconds ?? 0,
      secondary.simulationTimerDurationSeconds ?? 0
    ) || undefined,
    currentQuestionIndex: Math.max(
      primary.currentQuestionIndex ?? 0,
      secondary.currentQuestionIndex ?? 0
    ),
    isReviewingAnswer: freshest.isReviewingAnswer,
    scoreRevisions: scoreRevisions.length > 0 ? scoreRevisions : undefined,
    attempts: mergeSessionAttempts(primary.attempts, secondary.attempts)
  } satisfies QuizSession;
}

export function mergeQuizSessionCopies(
  primary: QuizSession,
  secondary: QuizSession
) {
  if((primary.answerEdits||secondary.answerEdits)&&primary.id!==secondary.id){
    // Exact legacy namespace mapping is permitted only for the current scoped owner.
    const owner=getActiveStorageUser();
    if(owner && owner!==GUEST_USER_ID){
      const prefix=`user-${owner}:`;
      if(!primary.id.startsWith("user-") && secondary.id===prefix+primary.id)primary={...primary,id:secondary.id};
      else if(!secondary.id.startsWith("user-") && primary.id===prefix+secondary.id)secondary={...secondary,id:primary.id};
    }
  }
  if(primary.id===secondary.id&&JSON.stringify(primary.questionOrder)===JSON.stringify(secondary.questionOrder)){
    const accepted=isAcceptedCompletion(primary)?primary:isAcceptedCompletion(secondary)?secondary:null;
    if(accepted){const regraded=syncAnswerEditGrades(regradeSessionForCurrentAnswerKey(accepted));return acceptCanonicalCompletion(regraded);}
  }
  const acceptedFlags=isAcceptedCompletion(primary)?primary:isAcceptedCompletion(secondary)?secondary:null;
  const flags=acceptedFlags?normalizedExamFlags(acceptedFlags):primary.id===secondary.id && (primary.examQuestionFlags||secondary.examQuestionFlags)?mergeExamFlags(primary,secondary):undefined;
  const answerMerged=mergeCanonicalAnswerEdits(primary,secondary);
  if(answerMerged){const accepted=isAcceptedCompletion(answerMerged);const regraded=syncAnswerEditGrades(regradeSessionForCurrentAnswerKey(flags?{...answerMerged,examQuestionFlags:flags}:answerMerged));return accepted?acceptCanonicalCompletion(regraded):regraded;}
  if (primary.examSessionSync !== undefined || secondary.examSessionSync !== undefined) {
    return mergeExamSessionCopies(primary, secondary);
  }
  return isSessionMoreComplete(primary, secondary)
    ? mergeDuplicateSessions(primary, secondary)
    : mergeDuplicateSessions(secondary, primary);
}

function dedupeSessionsByCanonicalId(sessions: QuizSession[]) {
  const dedupedBySession = new Map<string, QuizSession>();
  for (const session of sessions) {
    const key = sessionDedupeKey(session);
    const current = dedupedBySession.get(key);
    if (!current) {
      dedupedBySession.set(key, session);
      continue;
    }

    dedupedBySession.set(key, mergeQuizSessionCopies(session, current));
  }
  return Array.from(dedupedBySession.values());
}

/** Durable owner/session decision, re-read on every ingress (including cached readers).
 * No expiry/size eviction: removing a decision would revive delayed legacy copies.
 */
function reconciliationFenceKey(owner:string,id:string){return getScopedKeyForUser('quiz-reconciliation-fence',owner)+':'+id;}
function applyReconciliationFence(session:QuizSession, owner=getActiveStorageUser()):QuizSession {
 if(!isBrowser()||owner===GUEST_USER_ID)return session;
 const prefix=`user-${owner}:`;
 if(session.id.startsWith('user-')&&!session.id.startsWith(prefix))return session;
 const id=session.id.startsWith(prefix)?session.id:prefix+session.id;
 const key=reconciliationFenceKey(owner,id);
 const journal=completionJournalMemory.get(owner)?.get(id)?.canonical;
 if(journal&&isAcceptedCompletion(journal))return journal;
 const raw=safeLocalStorageGetItem(key+':accepted')??safeLocalStorageGetItem(key);
 if(!raw)return journal&&!journal.completedAt&&!isAcceptedCompletion(session)?{...session,completedAt:undefined,completionReceipt:undefined}:session;
 try {
  const fence=normalizeSession(JSON.parse(raw) as QuizSession);
  if(fence.id!==id)throw Error('scope');
  const incoming={...session,id};
  if(isAcceptedCompletion(fence))return fence;
  if(isAcceptedCompletion(incoming))return incoming;
  if(journal&&!journal.completedAt)return {...session,completedAt:undefined,completionReceipt:undefined};
  return mergeQuizSessionCopies(fence,incoming);
 }catch{ // Corrupt decisions fail closed for publication, without deleting raw copies.
  return {...session,completedAt:undefined,completionReceipt:undefined};
 }
}
function normalizeCompletedSessionList(sessions: QuizSession[],owner?:string) {
  return dedupeSessionsByCanonicalId(normalizeSessions(sessions).map(s=>applyReconciliationFence(s,owner??(/^user-([^:]+):/.exec(s.id)?.[1]??GUEST_USER_ID))))
    .filter((session) => Boolean(session.completedAt))
    .sort((left, right) =>
      (left.completedAt ?? left.startedAt).localeCompare(right.completedAt ?? right.startedAt)
    );
}

function parseCompletedSessionsRaw(raw: string | null) {
  if (!raw) return [] as QuizSession[];

  try {
    return normalizeCompletedSessionList(JSON.parse(raw) as QuizSession[]);
  } catch {
    return [] as QuizSession[];
  }
}

function isJsonWhitespace(char: string) {
  return char === " " || char === "\n" || char === "\r" || char === "\t";
}

function isEscapedJsonQuote(raw: string, quoteIndex: number) {
  let slashCount = 0;
  for (let index = quoteIndex - 1; index >= 0 && raw[index] === "\\"; index -= 1) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

function shouldSkipRecoveredSession(session: QuizSession, excludedSessionIds?: Set<string>) {
  return excludedSessionIds?.has(getCanonicalSessionId(session.id)) ?? false;
}

function parseRecentCompletedSessionsFromRaw(
  raw: string | null,
  limit = PENDING_COMPLETED_SESSION_UPLOAD_LIMIT,
  excludedSessionIds?: Set<string>
) {
  if (!raw || limit <= 0) return [] as QuizSession[];
  if (raw.length <= COMPLETED_SESSIONS_UPLOAD_RECOVERY_READ_LIMIT) {
    return parseCompletedSessionsRaw(raw)
      .filter((session) => !shouldSkipRecoveredSession(session, excludedSessionIds))
      .slice(-limit);
  }

  const sessions: QuizSession[] = [];
  let scanEnd = raw.length - 1;

  while (scanEnd >= 0 && isJsonWhitespace(raw[scanEnd])) scanEnd -= 1;
  if (raw[scanEnd] === "]") scanEnd -= 1;

  let depth = 0;
  let inString = false;
  let objectEnd = -1;

  for (let index = scanEnd; index >= 0 && sessions.length < limit; index -= 1) {
    const char = raw[index];

    if (char === "\"" && !isEscapedJsonQuote(raw, index)) {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (char === "}") {
      if (depth === 0) objectEnd = index + 1;
      depth += 1;
      continue;
    }

    if (char === "{") {
      depth -= 1;
      if (depth === 0 && objectEnd > index) {
        try {
          const session = normalizeSession(JSON.parse(raw.slice(index, objectEnd)) as QuizSession);
          if (session.completedAt && !shouldSkipRecoveredSession(session, excludedSessionIds)) {
            sessions.push(session);
          }
        } catch {
          // Keep scanning older sessions when one tail object is malformed.
        }
        objectEnd = -1;
      }
    }
  }

  return normalizeCompletedSessionList(sessions.reverse()).slice(-limit);
}

export function compactQuestionForStorage(question: Question): Question {
  return {
    id: question.id,
    subject: question.subject,
    chapter: question.chapter,
    section: question.section,
    stem: question.stem,
    explanation: question.explanation,
    testedConcept: question.testedConcept,
    answer: question.answer,
    options: question.options,
    acceptedAnswers: question.acceptedAnswers,
    answerCreditType: question.answerCreditType,
    source: question.source,
    sourceType: question.sourceType,
    sourceYear: question.sourceYear,
    sourceRound: question.sourceRound,
    paperCode: question.paperCode,
    officialExam: question.officialExam,
    examCode: question.examCode,
    originalQuestionNumber: question.originalQuestionNumber,
    memoryTip: question.memoryTip,
    optionAnalysis: question.optionAnalysis,
    difficulty: question.difficulty
  };
}

export function compactGeneratedQuestionsForStorage(session: QuizSession) {
  const generatedQuestions = (session.generatedQuestions ?? []).filter(Boolean);
  if (generatedQuestions.length === 0) return undefined;

  const retainedQuestions = generatedQuestions
    .filter((question) => question.sourceType !== "MOEX_PAST_EXAM")
    .map(compactQuestionForStorage);

  return retainedQuestions.length > 0 ? retainedQuestions : undefined;
}

export function compactSessionForStorage(session: QuizSession): QuizSession {
  return {
    ...session,
    generatedQuestions: compactGeneratedQuestionsForStorage(session)
  };
}

function normalizeQuestionExplanationOverride(
  override?: QuestionExplanationOverride | null
): QuestionExplanationOverride | null {
  return normalizeQuestionExplanationOverridePayload(override);
}

function getQuestionExplanationOverrideTime(override?: QuestionExplanationOverride | null) {
  const rawValue = override?.updatedAt;
  if (!rawValue) return null;
  const timestamp = Date.parse(rawValue);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function shouldReplaceQuestionExplanationOverride(
  currentOverride?: QuestionExplanationOverride | null,
  nextOverride?: QuestionExplanationOverride | null
) {
  if (!nextOverride) return false;
  if (!currentOverride) return true;
  // Legacy local/upload copies cannot erase a trusted full-format version.
  // Confirmed server restoration uses applyConfirmedExplanationVersion instead.
  if (currentOverride.readingFormat === "full-v1" && nextOverride.readingFormat !== "full-v1" && !nextOverride.replacementRevision) return false;

  const currentTime = getQuestionExplanationOverrideTime(currentOverride);
  const nextTime = getQuestionExplanationOverrideTime(nextOverride);

  if (currentTime !== null && nextTime !== null) {
    return nextTime >= currentTime;
  }

  if (currentTime !== null && nextTime === null) {
    return false;
  }

  return true;
}

function areQuestionExplanationOverridesEqual(
  leftOverride?: QuestionExplanationOverride | null,
  rightOverride?: QuestionExplanationOverride | null
) {
  if (!leftOverride || !rightOverride) return leftOverride === rightOverride;
  return (
    leftOverride.replacementRevision === rightOverride.replacementRevision &&
    leftOverride.readingFormat === rightOverride.readingFormat &&
    leftOverride.explanation === rightOverride.explanation &&
    (leftOverride.memoryTip ?? "") === (rightOverride.memoryTip ?? "") &&
    (leftOverride.model ?? "") === (rightOverride.model ?? "") &&
    (leftOverride.updatedAt ?? "") === (rightOverride.updatedAt ?? "") &&
    JSON.stringify(leftOverride.optionAnalysis ?? {}) ===
      JSON.stringify(rightOverride.optionAnalysis ?? {})
  );
}

export function mergeQuestionExplanationOverrides(
  currentOverrides: Record<string, QuestionExplanationOverride>,
  incomingOverrides: Record<string, QuestionExplanationOverride>
) {
  const merged = { ...currentOverrides };
  let changed = false;

  for (const [questionId, incomingOverride] of Object.entries(incomingOverrides)) {
    if (
      shouldReplaceQuestionExplanationOverride(merged[questionId], incomingOverride) &&
      !areQuestionExplanationOverridesEqual(merged[questionId], incomingOverride)
    ) {
      merged[questionId] = incomingOverride;
      changed = true;
    }
  }

  return changed ? merged : currentOverrides;
}

export function setActiveStorageUser(userId?: string) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(ACTIVE_USER_KEY, userId || GUEST_USER_ID);
}

export function getActiveStorageUser() {
  if (!isBrowser()) return GUEST_USER_ID;
  return safeLocalStorageGetItem(ACTIVE_USER_KEY) || GUEST_USER_ID;
}

function loadCurrentSessionDiscardMap(userId: string) {
  const raw = safeLocalStorageGetItem(
    getScopedKeyForUser(CURRENT_SESSION_DISCARDS_KEY, userId || GUEST_USER_ID)
  );
  if (!raw) return {} as Record<string, number>;

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const cutoff = Date.now() - CURRENT_SESSION_DISCARD_TTL_MS;
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([sessionId, discardedAt]) =>
          Boolean(sessionId) && typeof discardedAt === "number" && discardedAt >= cutoff
      )
    ) as Record<string, number>;
  } catch {
    return {} as Record<string, number>;
  }
}

export function isCurrentSessionDiscarded(
  sessionId: string,
  userId = getActiveStorageUser()
) {
  if (!isBrowser() || !sessionId) return false;
  return Boolean(loadCurrentSessionDiscardMap(userId)[getCanonicalSessionId(sessionId)]);
}

function markCurrentSessionDiscardedForUser(sessionId: string, userId: string) {
  const canonicalId = getCanonicalSessionId(sessionId);
  const discardMap = loadCurrentSessionDiscardMap(userId);
  discardMap[canonicalId] = Date.now();
  safeLocalStorageSetItem(
    getScopedKeyForUser(CURRENT_SESSION_DISCARDS_KEY, userId || GUEST_USER_ID),
    JSON.stringify(discardMap)
  );
}

export function discardCurrentSession(sessionId: string, userIds: string[] = []) {
  if (!isBrowser() || !sessionId) return;
  const scopedUserIds = Array.from(
    new Set([getActiveStorageUser(), GUEST_USER_ID, ...userIds].filter(Boolean))
  );
  for (const userId of scopedUserIds) {
    markCurrentSessionDiscardedForUser(sessionId, userId);
  }
  clearMatchingCurrentSessions(sessionId, userIds);
}

export function saveCurrentSession(session: QuizSession, owner = getActiveStorageUser()) {
  if (!isBrowser()) return false;
  const activeUser = owner;
  const canonicalId = getCanonicalSessionId(session.id);
  const alreadyCompleted = completedSessionIdMemoryCache.get(activeUser)?.has(canonicalId) ?? false;

  if (!session.completedAt && isCurrentSessionDiscarded(session.id, activeUser)) {
    clearMatchingCurrentSessions(session.id, [activeUser]);
    return false;
  }

  if (!session.completedAt && alreadyCompleted) {
    clearMatchingCurrentSessions(session.id, [activeUser]);
    return false;
  }

  const scopedKey = getScopedKeyForUser(CURRENT_SESSION_KEY, activeUser);
  const didPersist = tryPersistJsonToLocalStorageWithSessionFallback(
    scopedKey,
    JSON.stringify(compactSessionForStorage(session))
  );
  if (!didPersist) return false;

  if (getActiveStorageUser() === activeUser) window.dispatchEvent(new CustomEvent("current-session-change", { detail: session }));
  broadcastCompletedStorageChange({ userId: activeUser, current: true });
  return true;
}

export function loadCurrentSession(): QuizSession | null {
  return loadCurrentSessionForUser(getActiveStorageUser());
}

export function loadCurrentSessionForUser(userId: string): QuizSession | null {
  return loadCurrentSessionReadResultForUser(userId).session;
}

export function loadCurrentSessionReadResultForUser(userId: string): { session: QuizSession | null; hasUnreadableCopies: boolean } {
  if (!isBrowser()) return { session: null, hasUnreadableCopies: false };
  const scopedKey = getScopedKeyForUser(CURRENT_SESSION_KEY, userId);
  const rawCandidates = [
    safeSessionStorageGetItem(scopedKey),
    safeLocalStorageGetItem(scopedKey),
    userId === GUEST_USER_ID ? safeLocalStorageGetItem(CURRENT_SESSION_KEY) : null
  ].filter((raw): raw is string => Boolean(raw));

  const candidates: QuizSession[] = [];
  let hasUnreadableCopies = false;
  for (const raw of Array.from(new Set(rawCandidates))) {
    try {
      const session = normalizeSessionChecked(JSON.parse(raw));
      if (session && !session.completedAt && isCurrentSessionDiscarded(session.id, userId)) {
        continue;
      }
      candidates.push(session);
    } catch {
      // Preserve every raw copy; a malformed one must not hide another valid copy.
      hasUnreadableCopies = true;
    }
  }

  const journal = completionJournalMemory.get(userId);
  const visible = candidates.filter(session => {
    const id = session.id.startsWith("user-")?session.id:`user-${userId}:${session.id}`;
    return !journal?.get(id)?.canonical || !isAcceptedCompletion(journal.get(id)!.canonical!);
  });
  for(const row of journal?.values()??[]){
    // Preserve unsent versions after a reload, without marking them as results.
    const draft = row.pending ?? (row.canonical&&!row.canonical.completedAt?row.canonical:undefined);
    if(draft&&!isCurrentSessionDiscarded(draft.id,userId)){
      visible.push({...draft,completedAt:undefined,completionReceipt:undefined});
    }
  }
  const selected = dedupeSessionsByCanonicalId(visible)
    .sort((left, right) =>
      getSessionLatestActivity(right).localeCompare(getSessionLatestActivity(left))
    )[0] ?? null;

  return { session: selected, hasUnreadableCopies };
}

export function clearCurrentSession() {
  if (!isBrowser()) return;
  const activeUser = getActiveStorageUser();
  const scopedKey = getScopedKey(CURRENT_SESSION_KEY);
  safeLocalStorageRemoveItem(scopedKey);
  safeSessionStorageRemoveItem(scopedKey);
  window.dispatchEvent(new CustomEvent("current-session-change", { detail: null }));
  broadcastCompletedStorageChange({ userId: activeUser, current: true });
}

export function clearCurrentSessionForUser(userId: string) {
  if (!isBrowser()) return;
  const scopedKey = getScopedKeyForUser(CURRENT_SESSION_KEY, userId);
  safeLocalStorageRemoveItem(scopedKey);
  safeSessionStorageRemoveItem(scopedKey);
  broadcastCompletedStorageChange({ userId, current: true });
}

export function clearMatchingCurrentSessions(sessionId: string, userIds: string[] = []) {
  if (!isBrowser()) return;
  const canonicalId = getCanonicalSessionId(sessionId);
  const scopedUserIds = Array.from(new Set([getActiveStorageUser(), GUEST_USER_ID, ...userIds].filter(Boolean)));

  for (const userId of scopedUserIds) {
    const current = loadCurrentSessionForUser(userId);
    if (current && getCanonicalSessionId(current.id) === canonicalId) {
      const scopedKey = getScopedKeyForUser(CURRENT_SESSION_KEY, userId);
      safeLocalStorageRemoveItem(scopedKey);
      safeSessionStorageRemoveItem(scopedKey);
    }
  }

  const legacyRaw = safeLocalStorageGetItem(CURRENT_SESSION_KEY);
  if (legacyRaw) {
    try {
      const legacySession = normalizeSession(JSON.parse(legacyRaw) as QuizSession);
      if (getCanonicalSessionId(legacySession.id) === canonicalId) {
        safeLocalStorageRemoveItem(CURRENT_SESSION_KEY);
        safeSessionStorageRemoveItem(CURRENT_SESSION_KEY);
      }
    } catch {
      // Ignore malformed legacy current sessions.
    }
  }

  window.dispatchEvent(new CustomEvent("current-session-change", { detail: null }));
  for (const userId of scopedUserIds) {
    broadcastCompletedStorageChange({ userId, current: true });
  }
}

export function saveCompletedSession(session: QuizSession) {
  if (!isBrowser()) return;
  const activeUser = getActiveStorageUser();
  saveRecentCompletedSessionHandoffForUser(activeUser, session);
  mergeCompletedQuestionHistoryFromSessionsForUser(activeUser, [session]);

  if (
    getCompletedSessionsStorageLengthForUser(activeUser) > COMPLETED_SESSIONS_HEAVY_READ_LIMIT &&
    !completedSessionsMemoryCache.has(activeUser)
  ) {
    const normalized = normalizeCompletedSessionList([
      ...loadCloudCompletedSessionsForUser(activeUser),
      ...loadPendingCompletedSessionUploadsForUser(activeUser),
      ...loadRecentLocalCompletedSessionsForUploadForUser(
        activeUser,
        COMPLETED_SESSIONS_RECENT_RECOVERY_LIMIT
      ),
      session
    ]);
    saveCloudCompletedSessionsForUser(activeUser, normalized);
    cacheCompletedSessionsForUser(activeUser, normalized);
    for (const item of normalized) {
      clearMatchingCurrentSessions(item.id);
    }
    window.dispatchEvent(new CustomEvent("completed-sessions-change", { detail: normalized }));
    broadcastCompletedStorageChange({
      userId: activeUser,
      sessions: true,
      history: true,
      current: true,
      completedSessions: getCompletedSessionBroadcastPayload(normalized)
    });
    return true;
  }

  const sessions = loadCompletedSessions();
  const nextKey = sessionDedupeKey(session);
  const nextSessions = [...sessions.filter((item) => sessionDedupeKey(item) !== nextKey), session];
  return saveCompletedSessions(nextSessions);
}

export function saveCompletedSessions(sessions: QuizSession[]) {
  return saveCompletedSessionsForUser(getActiveStorageUser(), sessions);
}

export function saveCompletedSessionsForUser(userId: string, sessions: QuizSession[]) {
  if (!isBrowser()) return;
  const activeUser = userId || GUEST_USER_ID;
  const scopedKey = getScopedKeyForUser(COMPLETED_SESSIONS_KEY, activeUser);
  if(!preserveIncomingSessionRows(scopedKey,sessions))return false;
  const incoming = normalizeCompletedSessionList(sessions,activeUser);
  if(sessions.length>0&&incoming.length===0)return true; // Rejected ingress is not an explicit clear request.
  const normalized =
    incoming.length > 0
      ? normalizeCompletedSessionList([
          ...(completedSessionsMemoryCache.get(activeUser) ?? []),
          ...loadCloudCompletedSessionsForUser(activeUser),
          ...loadPendingCompletedSessionUploadsForUser(activeUser),
          ...loadRecentCompletedSessionHandoffForUser(activeUser),
          ...incoming
        ])
      : incoming;

  cacheCompletedSessionsForUser(activeUser, normalized);
  if (normalized.length > 0) {
    mergeCompletedQuestionHistoryFromSessionsForUser(activeUser, normalized);
  } else if(sessions.length===0) {
    saveCompletedQuestionHistoryEntriesForUser(activeUser, []);
  }

  const persisted = normalized.map(compactSessionForStorage);
  const didPersist = tryPersistJsonToLocalStorageWithSessionFallback(
    scopedKey,
    JSON.stringify(persisted)
  );

  if (!didPersist) {
    if (activeUser === getActiveStorageUser()) {
      window.dispatchEvent(new CustomEvent("completed-sessions-change", { detail: normalized }));
    }
    broadcastCompletedStorageChange({
      userId: activeUser,
      sessions: true,
      history: true,
      current: true,
      completedSessions: getCompletedSessionBroadcastPayload(normalized)
    });
    return false;
  }

  for (const session of persisted) {
    clearMatchingCurrentSessions(session.id, [activeUser]);
  }

  if (activeUser === getActiveStorageUser()) {
    window.dispatchEvent(new CustomEvent("completed-sessions-change", { detail: normalized }));
  }
  broadcastCompletedStorageChange({
    userId: activeUser,
    sessions: true,
    history: true,
    current: true,
    completedSessions: getCompletedSessionBroadcastPayload(normalized)
  });
  return true;
}

export function loadCompletedSessions(options: LoadCompletedSessionsOptions = {}): QuizSession[] {
  return loadCompletedSessionsAcrossUserScopes(getActiveStorageUser(), options);
}

export function getCompletedSessionsStorageLengthForUser(userId = getActiveStorageUser()) {
  if (!isBrowser()) return 0;
  const scopedRaw = safeLocalStorageGetItem(getScopedKeyForUser(COMPLETED_SESSIONS_KEY, userId));
  const legacyRaw = userId === GUEST_USER_ID ? safeLocalStorageGetItem(COMPLETED_SESSIONS_KEY) : null;
  return Math.max(scopedRaw?.length ?? 0, legacyRaw?.length ?? 0);
}

export function loadRecentLocalCompletedSessionsForUploadForUser(
  userId = getActiveStorageUser(),
  limit = PENDING_COMPLETED_SESSION_UPLOAD_LIMIT,
  excludedSessionIds?: Set<string>
) {
  if (!isBrowser()) return [] as QuizSession[];
  const rawValues = [
    safeLocalStorageGetItem(getScopedKeyForUser(COMPLETED_SESSIONS_KEY, userId)),
    safeSessionStorageGetItem(getScopedKeyForUser(COMPLETED_SESSIONS_KEY, userId)),
    userId === GUEST_USER_ID ? safeLocalStorageGetItem(COMPLETED_SESSIONS_KEY) : null,
    userId === GUEST_USER_ID ? safeSessionStorageGetItem(COMPLETED_SESSIONS_KEY) : null
  ].filter((raw): raw is string => Boolean(raw));
  const recoverableSessions = rawValues
    .flatMap((raw) => parseRecentCompletedSessionsFromRaw(raw, limit, excludedSessionIds));

  return normalizeCompletedSessionList(recoverableSessions,userId).slice(-limit);
}

export function loadCloudCompletedSessionsForUser(userId = getActiveStorageUser()) {
  if (!isBrowser()) return [] as QuizSession[];
  const scopedKey = getCloudCompletedSessionsScopedKeyForUser(userId);
  return normalizeCompletedSessionList([
    ...(fullCloudCompletedSessionsMemory.get(userId) ?? []),
    ...Array.from(completionJournalMemory.get(userId)?.values()??[]).flatMap(row=>row.canonical&&isAcceptedCompletion(row.canonical)?[row.canonical]:[]),
    ...parseCompletedSessionsRaw(safeLocalStorageGetItem(scopedKey)),
    ...parseCompletedSessionsRaw(safeSessionStorageGetItem(scopedKey))
  ],userId);
}

export function loadRecentCompletedSessionHandoffForUser(userId = getActiveStorageUser()) {
  if (!isBrowser()) return [] as QuizSession[];
  const scopedKey = getRecentCompletedSessionHandoffScopedKeyForUser(userId);
  return normalizeCompletedSessionList([
    ...parseCompletedSessionsRaw(safeLocalStorageGetItem(scopedKey)),
    ...parseCompletedSessionsRaw(safeSessionStorageGetItem(scopedKey)),
    ...(userId === GUEST_USER_ID
      ? parseCompletedSessionsRaw(safeLocalStorageGetItem(RECENT_COMPLETED_SESSION_HANDOFF_KEY))
      : []),
    ...(userId === GUEST_USER_ID
      ? parseCompletedSessionsRaw(safeSessionStorageGetItem(RECENT_COMPLETED_SESSION_HANDOFF_KEY))
      : [])
  ],userId).filter(isPublishedCompletion);
}

export function saveRecentCompletedSessionHandoffForUser(
  userId: string,
  sessions: QuizSession | QuizSession[]
) {
  if (!isBrowser()) return false;
  const rows=Array.isArray(sessions)?sessions:[sessions];
  if(!preserveIncomingSessionRows(getRecentCompletedSessionHandoffScopedKeyForUser(userId),rows))return false;
  const incoming = normalizeSessions(rows).map(s=>applyReconciliationFence(s,userId));
  const normalized = normalizeCompletedSessionList([
    ...loadRecentCompletedSessionHandoffForUser(userId),
    ...incoming
  ]).slice(-RECENT_COMPLETED_SESSION_HANDOFF_LIMIT);
  const scopedKey = getRecentCompletedSessionHandoffScopedKeyForUser(userId);
  const payload = JSON.stringify(normalized.map(compactSessionForStorage));
  const didStore = persistCriticalCompletedSessionPayload(userId, scopedKey, payload);

  completedSessionsMemoryCache.delete(userId);
  completedSessionIdMemoryCache.delete(userId);
  broadcastCompletedStorageChange({
    userId,
    sessions: true,
    history: true,
    completedSessions: getCompletedSessionBroadcastPayload(normalized)
  });

  return didStore;
}

export function saveCloudCompletedSessionsForUser(
  userId: string,
  sessions: QuizSession[],
  options: CompletedSessionStorageMutationOptions = {}
) {
  if (!isBrowser()) return false;
  const scopedKey = getCloudCompletedSessionsScopedKeyForUser(userId);
  if(!preserveIncomingSessionRows(scopedKey,sessions))return false;
  const normalized = normalizeCompletedSessionList([
    ...(fullCloudCompletedSessionsMemory.get(userId) ?? []),
    ...sessions
  ],userId);
  fullCloudCompletedSessionsMemory.set(userId, normalized);
  const fullPayload = JSON.stringify(normalized.map(compactSessionForStorage));
  let didPersist = safeLocalStorageSetItem(scopedKey, fullPayload);

  if (didPersist) {
    safeSessionStorageRemoveItem(scopedKey);
  } else {
    didPersist = Boolean(safeSessionStorageSetItem(scopedKey, fullPayload));

    for (const limit of CLOUD_COMPLETED_SESSIONS_FALLBACK_LIMITS) {
      if (normalized.length <= limit) continue;

      const fallbackPayload = JSON.stringify(
        normalized.slice(-limit).map(compactSessionForStorage)
      );
      if (safeLocalStorageSetItem(scopedKey, fallbackPayload)) {
        didPersist = true;
        break;
      }
    }
  }

  if (didPersist) {
    completedSessionsMemoryCache.delete(userId);
    completedSessionIdMemoryCache.delete(userId);
  } else {
    cacheCompletedSessionsForUser(
      userId,
      normalizeCompletedSessionList([
        ...(completedSessionsMemoryCache.get(userId) ?? []),
        ...normalized,
        ...loadPendingCompletedSessionUploadsForUser(userId)
      ])
    );
  }

  if (normalized.length > 0) {
    mergeCompletedQuestionHistoryFromSessionsForUser(userId, normalized);
  }

  if (options.notify !== false && userId === getActiveStorageUser()) {
    window.dispatchEvent(
      new CustomEvent("completed-sessions-change", {
        detail: loadCompletedSessionsForUser(userId)
      })
    );
  }

  if (options.broadcast !== false) {
    broadcastCompletedStorageChange({
      userId,
      sessions: true,
      history: true,
      completedSessions: getCompletedSessionBroadcastPayload(normalized)
    });
  }
  return didPersist;
}

function getPendingCompletedSessionUploadsScopedKeyForUser(userId: string) {
  return getScopedKeyForUser(PENDING_COMPLETED_SESSION_UPLOADS_KEY, userId);
}

export function loadPendingCompletedSessionUploadsForUser(userId = getActiveStorageUser()) {
  if (!isBrowser()) return [] as QuizSession[];
  const scopedKey = getPendingCompletedSessionUploadsScopedKeyForUser(userId);
  const localSessions = parseCompletedSessionsRaw(safeLocalStorageGetItem(scopedKey));
  const sessionSessions = parseCompletedSessionsRaw(safeSessionStorageGetItem(scopedKey));
  const journal = completionJournalMemory.get(userId);
  const retained = [...localSessions, ...sessionSessions].filter(session => {
    const id = session.id.startsWith("user-") ? session.id : `user-${userId}:${session.id}`;
    return !journal?.get(id)?.canonical;
  });
  return normalizeCompletedSessionList([
    ...retained, ...Array.from(journal?.values()??[]).flatMap(row=>row.pending?[row.pending]:[])
  ],userId);
}

function savePendingCompletedSessionUploadsForUser(
  userId: string,
  sessions: QuizSession[],
  options: CompletedSessionStorageMutationOptions = {}
) {
  if (!isBrowser()) return false;
  const scopedKey = getPendingCompletedSessionUploadsScopedKeyForUser(userId);
  const normalized = normalizeCompletedSessionList(sessions,userId)
    .slice(-PENDING_COMPLETED_SESSION_UPLOAD_LIMIT);
  const payload = JSON.stringify(normalized.map(compactSessionForStorage));
  const didStore = persistCriticalCompletedSessionPayload(userId, scopedKey, payload);

  if (!options.preserveCompletedSessionCache) {
    completedSessionsMemoryCache.delete(userId);
    completedSessionIdMemoryCache.delete(userId);
  }

  if (options.notify !== false && userId === getActiveStorageUser()) {
    window.dispatchEvent(
      new CustomEvent("completed-sessions-change", {
        detail: loadCompletedSessionsForUser(userId)
      })
    );
  }

  if (options.broadcast !== false) {
    broadcastCompletedStorageChange({
      userId,
      sessions: true,
      pending: true,
      history: true,
      completedSessions: getCompletedSessionBroadcastPayload(normalized)
    });
  }
  return didStore;
}


function applyJournalRow(owner: string, row: Awaited<ReturnType<typeof readCompletionJournal>>[number]) {
  const map = completionJournalMemory.get(owner) ?? new Map();
  const previous = map.get(row.id);
  if (!previous?.canonical || !isAcceptedCompletion(previous.canonical)) {
    map.set(row.id, {
      ...row,
      pending: row.pending ? normalizeSession(row.pending) : undefined,
      canonical: row.canonical ? normalizeSession(row.canonical) : undefined
    });
  }
  completionJournalMemory.set(owner, map);
  completedSessionsMemoryCache.delete(owner);
  completedSessionIdMemoryCache.delete(owner);
}

async function migrateLegacyCompletionArchives(owner:string) {
  if(migratingCompletionArchives.has(owner)||owner!==getActiveStorageUser())return;
  migratingCompletionArchives.add(owner);
  try {
    const prefix=getScopedKeyForUser("quiz-completion-recovery",owner)+":user-"+owner+":";
    for(const [scope,storage] of [["local",window.localStorage],["session",window.sessionStorage]] as const){
      const keys=Array.from({length:storage.length},(_,index)=>storage.key(index)??"");
      for(const key of keys){
        if(!key.startsWith(prefix)||getActiveStorageUser()!==owner)continue;
        const raw=storage.getItem(key);
        if(raw!==null&&await archiveLegacyCompletionBytes(owner,scope+":"+key,raw)&&storage.getItem(key)===raw){
          storage.removeItem(key);
        }
      }
    }
  } catch { /* Keep original bytes if any archival or storage operation fails. */ }
  finally { migratingCompletionArchives.delete(owner); }
}

export async function hydrateCompletionJournalForUser(owner: string) {
  if (!isBrowser() || owner === GUEST_USER_ID) return;
  try {
    for (const row of await readCompletionJournal(owner)) applyJournalRow(owner,row);
    void migrateLegacyCompletionArchives(owner);
    if(owner===getActiveStorageUser()){
      window.dispatchEvent(new CustomEvent("completed-sessions-change",{detail:loadCompletedSessionsForUser(owner)}));
    }
  } catch { /* Older/private browsers keep the existing Web Storage fallback. */ }
}

export async function stageDurableCompletionForUser(owner:string, proposal:QuizSession) {
  if (!isBrowser() || !proposal.id.startsWith(`user-${owner}:`) || !proposal.completedAt) return false;
  try {
    normalizeSessionChecked(proposal);
    applyJournalRow(owner,await writeCompletionJournal(owner,proposal,undefined,mergeQuizSessionCopies));
    broadcastCompletedStorageChange({userId:owner,sessions:true,pending:true});
    return true;
  } catch {
    return queuePendingCompletedSessionUploadForUser(owner,proposal);
  }
}

export async function reconcileServerQuizSessionDurably(owner:string, canonical:QuizSession, proposed:QuizSession) {
  // Legacy non-versioned sessions retain the previous behavior.
  if(!proposed.answerEdits) return reconcileServerQuizSession(owner,canonical,proposed);
  let row: Awaited<ReturnType<typeof readCompletionJournal>>[number];
  try {
    row=await writeCompletionJournal(owner,proposed,canonical,mergeQuizSessionCopies);
  } catch {
    return reconcileServerQuizSession(owner,canonical,proposed);
  }
  applyJournalRow(owner,row);
  const decision=normalizeSession(row.canonical??canonical);
  // Older tabs prefer this terminal fence; the IDB decision is authoritative
  // for new readers and remains durable even if the optional cache cannot fit.
  if(isAcceptedCompletion(decision)){
    writeCriticalLocalStorage(owner,reconciliationFenceKey(owner,decision.id)+":accepted",JSON.stringify(decision));
    mergeCompletedQuestionHistoryFromSessionsForUser(owner,[decision]);
  } else {
    const recovered=mergeQuizSessionCopies(decision,{...proposed,completedAt:undefined,completionReceipt:undefined});
    persistCriticalCompletedSessionPayload(owner,getScopedKeyForUser(CURRENT_SESSION_KEY,owner),JSON.stringify(compactSessionForStorage(recovered)));
  }
  if(owner===getActiveStorageUser())window.dispatchEvent(new CustomEvent("completed-sessions-change",{detail:loadCompletedSessionsForUser(owner)}));
  broadcastCompletedStorageChange({userId:owner,sessions:true,history:true,pending:true});
  return decision;
}

export function queuePendingCompletedSessionUploadForUser(userId: string, sessions: QuizSession | QuizSession[]) {
  if (!isBrowser()) return false;
  const rows=(Array.isArray(sessions)?sessions:[sessions]).filter(s=>{
    const id=s.id.startsWith("user-")?s.id:`user-${userId}:${s.id}`;
    return !completionJournalMemory.get(userId)?.get(id)?.canonical;
  });
  if(!rows.length)return true;
  if(!preserveIncomingSessionRows(getPendingCompletedSessionUploadsScopedKeyForUser(userId),rows))return false;
  const incoming = normalizeSessions(rows).map(s=>applyReconciliationFence(s,userId));
  const nextSessions = normalizeCompletedSessionList([
    ...loadPendingCompletedSessionUploadsForUser(userId),
    ...incoming
  ]);
  return savePendingCompletedSessionUploadsForUser(userId, nextSessions);
}

export function removePendingCompletedSessionUploadsForUser(
  userId: string,
  sessions: QuizSession | QuizSession[],
  options: CompletedSessionStorageMutationOptions = {}
) {
  if (!isBrowser()) return false;
  const sessionList = Array.isArray(sessions) ? sessions : [sessions];
  const completedIds = new Set(sessionList.map((session) => getCanonicalSessionId(session.id)));
  const remaining = loadPendingCompletedSessionUploadsForUser(userId)
    .filter((session) => !completedIds.has(getCanonicalSessionId(session.id)));
  return savePendingCompletedSessionUploadsForUser(userId, remaining, options);
}

export function commitUploadedCompletedSessionsForUser(
  userId: string,
  sessions: QuizSession | QuizSession[],
  pendingSourceUserIds: string[] = [userId]
) {
  if (!isBrowser()) return false;
  const rows=Array.isArray(sessions)?sessions:[sessions];
  if(!preserveIncomingSessionRows(getCloudCompletedSessionsScopedKeyForUser(userId),rows))return false;
  const incoming = normalizeCompletedSessionList(rows,userId);
  if (incoming.length === 0) return false;

  const didPersist = saveCloudCompletedSessionsForUser(
    userId,
    normalizeCompletedSessionList([
      ...loadCloudCompletedSessionsForUser(userId),
      ...incoming
    ]),
    { notify: false, broadcast: false }
  );

  for (const sourceUserId of Array.from(new Set(pendingSourceUserIds.filter(Boolean)))) {
    removePendingCompletedSessionUploadsForUser(sourceUserId, incoming, {
      notify: false,
      broadcast: false,
      preserveCompletedSessionCache: true
    });
  }

  if (userId === getActiveStorageUser()) {
    window.dispatchEvent(
      new CustomEvent("completed-sessions-change", {
        detail: loadCompletedSessionsForUser(userId, { includeFullLocalHistory: true })
      })
    );
  }

  broadcastCompletedStorageChange({
    userId,
    sessions: true,
    history: true,
    completedSessions: getCompletedSessionBroadcastPayload(incoming)
  });

  return didPersist;
}

function loadCompletedSessionsIncludingPendingForUser(
  userId: string,
  options: LoadCompletedSessionsOptions = {}
): QuizSession[] {
  if (!isBrowser()) return [];
  const cachedSessions = completedSessionsMemoryCache.get(userId);
  if (cachedSessions && !options.includeFullLocalHistory) return cachedSessions;
  const memorySessions = cachedSessions ?? [];

  const cloudSessions = loadCloudCompletedSessionsForUser(userId);
  const handoffSessions = loadRecentCompletedSessionHandoffForUser(userId);
  const pendingSessions = loadPendingCompletedSessionUploadsForUser(userId);
  const scopedKey = getScopedKeyForUser(COMPLETED_SESSIONS_KEY, userId);
  const sessionStorageSessions = [
    ...parseCompletedSessionsRaw(safeSessionStorageGetItem(scopedKey)),
    ...parseCompletedSessionsRaw(
      userId === GUEST_USER_ID ? safeSessionStorageGetItem(COMPLETED_SESSIONS_KEY) : null
    )
  ];
  const raw =
    safeLocalStorageGetItem(scopedKey) ??
    (userId === GUEST_USER_ID ? getLegacyOrScopedRaw(COMPLETED_SESSIONS_KEY) : null);
  if (!raw) {
    const normalized = normalizeCompletedSessionList([
      ...memorySessions,
      ...sessionStorageSessions,
      ...handoffSessions,
      ...cloudSessions,
      ...pendingSessions
    ]);
    cacheCompletedSessionsForUser(userId, normalized);
    return normalized;
  }

  if (raw.length > COMPLETED_SESSIONS_HEAVY_READ_LIMIT) {
    if (raw.length > COMPLETED_SESSIONS_UPLOAD_RECOVERY_READ_LIMIT && !options.includeFullLocalHistory) {
      const normalized = normalizeCompletedSessionList([
        ...memorySessions,
        ...sessionStorageSessions,
        ...handoffSessions,
        ...cloudSessions,
        ...pendingSessions,
        ...loadRecentLocalCompletedSessionsForUploadForUser(
          userId,
          COMPLETED_SESSIONS_RECENT_RECOVERY_LIMIT
        )
      ]);
      cacheCompletedSessionsForUser(userId, normalized);
      return normalized;
    }

    const normalized = normalizeCompletedSessionList([
      ...memorySessions,
      ...parseCompletedSessionsRaw(raw),
      ...sessionStorageSessions,
      ...handoffSessions,
      ...cloudSessions,
      ...pendingSessions
    ]);
    cacheCompletedSessionsForUser(userId, normalized);
    return normalized;
  }

  const normalized = normalizeCompletedSessionList([
    ...memorySessions,
    ...parseCompletedSessionsRaw(raw),
    ...sessionStorageSessions,
    ...handoffSessions,
    ...cloudSessions,
    ...pendingSessions
  ]);
  cacheCompletedSessionsForUser(userId, normalized);
  return normalized;
}

export function loadCompletedSessionsForUser(userId:string,options:LoadCompletedSessionsOptions={}){
 return normalizeCompletedSessionList(loadCompletedSessionsIncludingPendingForUser(userId,options),userId).filter(isPublishedCompletion);
}

export function loadCompletedSessionsAcrossUserScopes(
  userId = getActiveStorageUser(),
  options: LoadCompletedSessionsOptions = {}
) {
  if (!isBrowser()) return [] as QuizSession[];
  return normalizeCompletedSessionList(
    getCompletedHistorySourceUserIds(userId).flatMap((sourceUserId) =>
      loadCompletedSessionsForUser(sourceUserId, options)
    )
  );
}

export function clearHistory() {
  if (!isBrowser()) return;
  const activeUser = getActiveStorageUser();
  fullCloudCompletedSessionsMemory.delete(activeUser);
  completedSessionsMemoryCache.delete(activeUser);
  completedSessionIdMemoryCache.delete(activeUser);
  completedQuestionHistoryMemoryCache.delete(activeUser);
  safeLocalStorageRemoveItem(getScopedKey(COMPLETED_SESSIONS_KEY));
  safeLocalStorageRemoveItem(getScopedKey(CLOUD_COMPLETED_SESSIONS_KEY));
  safeLocalStorageRemoveItem(getScopedKey(PENDING_COMPLETED_SESSION_UPLOADS_KEY));
  safeLocalStorageRemoveItem(getScopedKey(RECENT_COMPLETED_SESSION_HANDOFF_KEY));
  safeSessionStorageRemoveItem(getScopedKey(COMPLETED_SESSIONS_KEY));
  safeSessionStorageRemoveItem(getScopedKey(CLOUD_COMPLETED_SESSIONS_KEY));
  safeSessionStorageRemoveItem(getScopedKey(PENDING_COMPLETED_SESSION_UPLOADS_KEY));
  safeSessionStorageRemoveItem(getScopedKey(RECENT_COMPLETED_SESSION_HANDOFF_KEY));
  safeLocalStorageRemoveItem(getScopedKey(COMPLETED_QUESTION_HISTORY_KEY));
  safeSessionStorageRemoveItem(getScopedKey(COMPLETED_QUESTION_HISTORY_KEY));
  safeLocalStorageRemoveItem(getScopedKey(CURRENT_SESSION_KEY));
  safeSessionStorageRemoveItem(getScopedKey(CURRENT_SESSION_KEY));
  safeLocalStorageRemoveItem(getScopedKey(CURRENT_SESSION_DISCARDS_KEY));
  broadcastCompletedStorageChange({
    userId: activeUser,
    resetHistory: true,
    sessions: true,
    history: true,
    current: true
  });
}

export function saveQuizSettings(settings: QuizSettings) {
  if (!isBrowser()) return;
  const scopedKey = getScopedKey(QUIZ_SETTINGS_KEY);
  const serializedSettings = JSON.stringify(settings);
  const didPersist = safeLocalStorageSetItem(scopedKey, serializedSettings);
  if (didPersist) {
    safeSessionStorageRemoveItem(scopedKey);
    return;
  }

  // If a student's browser storage is already full, keep the newest start-page
  // choice alive for this tab instead of falling back to an older subject.
  safeSessionStorageSetItem(scopedKey, serializedSettings);
}

export function loadQuizSettings(): QuizSettings | null {
  if (!isBrowser()) return null;
  const scopedKey = getScopedKey(QUIZ_SETTINGS_KEY);
  const raw = safeSessionStorageGetItem(scopedKey) ?? getLegacyOrScopedRaw(QUIZ_SETTINGS_KEY);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as QuizSettings;
  } catch {
    return null;
  }
}

export function loadQuestionExplanationOverrides() {
  if (!isBrowser()) return {} as Record<string, QuestionExplanationOverride>;
  const raw = getLegacyOrScopedRaw(QUESTION_EXPLANATION_OVERRIDES_KEY);
  let disk: Record<string,QuestionExplanationOverride> = {};
  try {
    const parsed = JSON.parse(raw || "{}") as Record<string, QuestionExplanationOverride>;
    disk=Object.fromEntries(Object.entries(parsed).map(([id,value])=>[id,normalizeQuestionExplanationOverride(value)]).filter((entry):entry is [string,QuestionExplanationOverride]=>Boolean(entry[1])));
  } catch {}
  const overlay=questionExplanationMemoryOverlay.get(getActiveStorageUser());
  if(!overlay)return disk;
  const next={...disk};
  for(const [id,value] of Object.entries(overlay)){if(value)next[id]=value;else delete next[id];}
  return next;
}

function preserveExplanationOverlay(values:Record<string,QuestionExplanationOverride|null>) {
 const owner=getActiveStorageUser();
 questionExplanationMemoryOverlay.set(owner,{...(questionExplanationMemoryOverlay.get(owner)||{}),...values});
}
function persistExplanationOverrides(values:Record<string,QuestionExplanationOverride>) {
 const owner=getActiveStorageUser();
 if(safeLocalStorageSetItem(getScopedKey(QUESTION_EXPLANATION_OVERRIDES_KEY),JSON.stringify(values)))questionExplanationMemoryOverlay.delete(owner);
}

export function loadQuestionExplanationOverride(questionId: string) {
  return loadQuestionExplanationOverrides()[questionId];
}

export function loadQuestionExplanationOverridesForIds(questionIds: string[]) {
  const allOverrides = loadQuestionExplanationOverrides();
  return Object.fromEntries(
    questionIds
      .map((questionId) => {
        const override = allOverrides[questionId];
        if (!override) return null;
        return [questionId, override] as const;
      })
      .filter((entry): entry is readonly [string, QuestionExplanationOverride] => Boolean(entry))
  );
}

const QUESTION_EXPLANATION_PENDING_SYNC_LIMIT = 200;

export function getPendingQuestionExplanationOverrideSync(
  questionIds: string[],
  sharedOverrides: Record<string, QuestionExplanationOverride>
) {
  const lookupQuestionIds = Array.from(
    new Set(questionIds.map((questionId) => questionId.trim()).filter(Boolean))
  ).slice(0, QUESTION_EXPLANATION_PENDING_SYNC_LIMIT);
  const localOverrides = loadQuestionExplanationOverridesForIds(lookupQuestionIds);

  return Object.entries(localOverrides)
    .filter(([questionId, localOverride]) => {
      if(localOverride.replacementRevision || localOverride.readingFormat === "full-v1")return false; // versioned writes are server-only
      const sharedOverride = sharedOverrides[questionId];
      if (!sharedOverride) return true;

      const localUpdatedAt = localOverride.updatedAt ?? "";
      const sharedUpdatedAt = sharedOverride.updatedAt ?? "";
      if (localUpdatedAt && sharedUpdatedAt && localUpdatedAt <= sharedUpdatedAt) {
        return false;
      }

      return (
        localOverride.explanation !== sharedOverride.explanation ||
        JSON.stringify(localOverride.optionAnalysis ?? {}) !==
          JSON.stringify(sharedOverride.optionAnalysis ?? {}) ||
        (localOverride.memoryTip ?? "") !== (sharedOverride.memoryTip ?? "") ||
        (localOverride.model ?? "") !== (sharedOverride.model ?? "")
      );
    })
    .map(([questionId, override]) => ({
      questionId,
      override
    }));
}

export function saveQuestionExplanationOverride(
  questionId: string,
  override: QuestionExplanationOverride
) {
  if (!isBrowser()) return;
  saveQuestionExplanationOverrides({
    [questionId]: override
  });
}

export function saveQuestionExplanationOverrides(
  overrides: Record<string, QuestionExplanationOverride>
) {
  if (!isBrowser()) return;
  const current = loadQuestionExplanationOverrides();
  const normalizedIncoming = Object.fromEntries(
    Object.entries(overrides)
      .map(([questionId, override]) => {
        const normalized = normalizeQuestionExplanationOverride(override);
        if (!normalized) return null;
        return [questionId, normalized] as const;
      })
      .filter((entry): entry is readonly [string, QuestionExplanationOverride] => Boolean(entry))
  );
  const next = mergeQuestionExplanationOverrides(current, normalizedIncoming);
  const accepted=Object.fromEntries(Object.entries(normalizedIncoming).filter(([id,value])=>next[id]===value));
  preserveExplanationOverlay(accepted);
  persistExplanationOverrides(next);
  for(const [id,value] of Object.entries(normalizedIncoming)){
    if(next[id]===value && (value.replacementRevision || value.readingFormat === "full-v1") && (current[id]?.replacementRevision!==value.replacementRevision || current[id]?.readingFormat!==value.readingFormat))
      window.dispatchEvent(new CustomEvent("explanation-version-changed",{detail:{id,saved:value}}));
  }
}

/** Apply a confirmed server version, including a restore to no shared row. */
export function applyConfirmedExplanationVersion(questionId:string,override:QuestionExplanationOverride|null){
 if(!isBrowser())return;
 const current=loadQuestionExplanationOverrides();
 if(override)current[questionId]=override;else delete current[questionId];
 preserveExplanationOverlay({[questionId]:override});
 persistExplanationOverrides(current);
 window.dispatchEvent(new CustomEvent("explanation-version-changed",{detail:{id:questionId,saved:override}}));
}

export type HomeToneMode = "calm" | "anxious";
export type ThemeMode = "light" | "dark";
export type PracticeYearRange = {
  yearFrom: number;
  yearTo: number;
};

export type PracticeQuestionCount = 5 | 10 | 15 | 20 | 25 | 30 | 35 | 40 | 45 | 50;
export type ReviewCompletionThreshold = 1 | 2;

export function saveHomeToneMode(mode: HomeToneMode) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(HOME_TONE_MODE_KEY), mode);
  window.dispatchEvent(new CustomEvent("home-tone-mode-change", { detail: mode }));
}

export function loadHomeToneMode(): HomeToneMode {
  if (!isBrowser()) return "calm";
  const raw = getLegacyOrScopedRaw(HOME_TONE_MODE_KEY);
  return raw === "anxious" ? "anxious" : "calm";
}

export function saveThemeMode(mode: ThemeMode) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(THEME_MODE_KEY), mode);
  window.dispatchEvent(new CustomEvent("theme-mode-change", { detail: mode }));
}

export function loadThemeMode(): ThemeMode {
  if (!isBrowser()) return "light";
  const raw = getLegacyOrScopedRaw(THEME_MODE_KEY);
  return raw === "dark" ? "dark" : "light";
}

export function savePracticeYearRange(range: PracticeYearRange) {
  if (!isBrowser()) return;
  const normalized = normalizePracticeYearRange(range);
  safeLocalStorageSetItem(getScopedKey(PRACTICE_YEAR_RANGE_KEY), JSON.stringify(normalized));
  window.dispatchEvent(new CustomEvent("practice-year-range-change", { detail: normalized }));
}

export function savePracticeQuestionCount(count: PracticeQuestionCount) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(PRACTICE_QUESTION_COUNT_KEY), String(count));
  window.dispatchEvent(new CustomEvent("practice-question-count-change", { detail: count }));
}

export function loadPracticeQuestionCount(defaultCount: PracticeQuestionCount = 10): PracticeQuestionCount {
  if (!isBrowser()) return defaultCount;
  const raw = getLegacyOrScopedRaw(PRACTICE_QUESTION_COUNT_KEY);
  const value = Number(raw);
  return [5, 10, 15, 20, 25, 30, 35, 40, 45, 50].includes(value)
    ? (value as PracticeQuestionCount)
    : defaultCount;
}

export function savePracticeStopAfterReview(enabled: boolean) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(PRACTICE_STOP_AFTER_REVIEW_KEY), enabled ? "true" : "false");
  window.dispatchEvent(new CustomEvent("practice-stop-after-review-change", { detail: enabled }));
}

export function loadPracticeStopAfterReview(defaultValue = false) {
  if (!isBrowser()) return defaultValue;
  const raw = getLegacyOrScopedRaw(PRACTICE_STOP_AFTER_REVIEW_KEY);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return defaultValue;
}

export function savePracticeFastAnswerMode(enabled: boolean) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(PRACTICE_FAST_ANSWER_MODE_KEY), enabled ? "true" : "false");
  window.dispatchEvent(new CustomEvent("practice-fast-answer-mode-change", { detail: enabled }));
}

export function loadPracticeFastAnswerMode(defaultValue = false) {
  if (!isBrowser()) return defaultValue;
  const raw = getLegacyOrScopedRaw(PRACTICE_FAST_ANSWER_MODE_KEY);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return defaultValue;
}

export function saveReviewCompletionThreshold(threshold: ReviewCompletionThreshold) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(REVIEW_COMPLETION_THRESHOLD_KEY), String(threshold));
  window.dispatchEvent(new CustomEvent("review-completion-threshold-change", { detail: threshold }));
}

export function loadReviewCompletionThreshold(
  defaultValue: ReviewCompletionThreshold = 2
): ReviewCompletionThreshold {
  if (!isBrowser()) return defaultValue;
  const raw = getLegacyOrScopedRaw(REVIEW_COMPLETION_THRESHOLD_KEY);
  return raw === "1" || raw === "2" ? (Number(raw) as ReviewCompletionThreshold) : defaultValue;
}

export function saveKeyboardQuestionNavigation(enabled: boolean) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(KEYBOARD_QUESTION_NAVIGATION_KEY), enabled ? "true" : "false");
  window.dispatchEvent(new CustomEvent("keyboard-question-navigation-change", { detail: enabled }));
}

export function loadKeyboardQuestionNavigation(defaultValue = false) {
  if (!isBrowser()) return defaultValue;
  const raw = getLegacyOrScopedRaw(KEYBOARD_QUESTION_NAVIGATION_KEY);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return defaultValue;
}

export function saveSimulationConfidenceCalibration(enabled: boolean) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(SIMULATION_CONFIDENCE_CALIBRATION_KEY), enabled ? "true" : "false");
  window.dispatchEvent(new CustomEvent("simulation-confidence-calibration-change", { detail: enabled }));
}

export function loadSimulationConfidenceCalibration(defaultValue = true) {
  if (!isBrowser()) return defaultValue;
  const raw = getLegacyOrScopedRaw(SIMULATION_CONFIDENCE_CALIBRATION_KEY);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return defaultValue;
}

export function saveSimulationOptionElimination(enabled: boolean) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(SIMULATION_OPTION_ELIMINATION_KEY), enabled ? "true" : "false");
  window.dispatchEvent(new CustomEvent("simulation-option-elimination-change", { detail: enabled }));
}

export function loadSimulationOptionElimination(defaultValue = false) {
  if (!isBrowser()) return defaultValue;
  const raw = getLegacyOrScopedRaw(SIMULATION_OPTION_ELIMINATION_KEY);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return defaultValue;
}

export function savePharmacologyReverseSwipe(enabled: boolean) {
  if (!isBrowser()) return;
  safeLocalStorageSetItem(getScopedKey(PHARMACOLOGY_REVERSE_SWIPE_KEY), enabled ? "true" : "false");
  window.dispatchEvent(new CustomEvent("pharmacology-reverse-swipe-change", { detail: enabled }));
}

export function loadPharmacologyReverseSwipe(defaultValue = false) {
  if (!isBrowser()) return defaultValue;
  const raw = getLegacyOrScopedRaw(PHARMACOLOGY_REVERSE_SWIPE_KEY);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return defaultValue;
}

export function loadPracticeYearRange(defaultRange?: PracticeYearRange): PracticeYearRange | null {
  if (!isBrowser()) return defaultRange ?? null;
  const raw = getLegacyOrScopedRaw(PRACTICE_YEAR_RANGE_KEY);
  if (!raw) return defaultRange ?? null;

  try {
    const parsed = JSON.parse(raw) as Partial<PracticeYearRange>;
    if (
      typeof parsed.yearFrom === "number" &&
      Number.isFinite(parsed.yearFrom) &&
      typeof parsed.yearTo === "number" &&
      Number.isFinite(parsed.yearTo)
    ) {
      return normalizePracticeYearRange({
        yearFrom: parsed.yearFrom,
        yearTo: parsed.yearTo
      });
    }
  } catch {
    return defaultRange ?? null;
  }

  return defaultRange ?? null;
}

export function applyQuestionExplanationOverride(question: Question): Question {
  const override = loadQuestionExplanationOverride(question.id);
  if (hasReviewedExplanation(question.id) && !override?.replacementRevision) return question;
  if (!override) return question;

  return {
    ...question,
    explanation: override.explanation || question.explanation,
    optionAnalysis: override.optionAnalysis ?? question.optionAnalysis,
    memoryTip: override.memoryTip ?? question.memoryTip
  };
}

/** Reconcile only exact owner/session aliases after an authenticated server response.
 * Archive the rejected proposal first; it is recovery data, not another result source.
 */
export function reconcileServerQuizSession(userId:string, canonical:QuizSession, proposed:QuizSession) {
 if(!isBrowser())return;
 const prefix=`user-${userId}:`;
 if(!canonical.id.startsWith(prefix)||canonical.id!==proposed.id)throw Error('COMPLETION_SCOPE_MISMATCH');
 const bare=canonical.id.slice(prefix.length);
 if(!bare||bare.startsWith('user-'))throw Error('COMPLETION_SCOPE_MISMATCH');
 const matches=(s:QuizSession)=>s.id===canonical.id||s.id===bare;
 const keys=[getScopedKeyForUser(COMPLETED_SESSIONS_KEY,userId),getCloudCompletedSessionsScopedKeyForUser(userId),getPendingCompletedSessionUploadsScopedKeyForUser(userId),getRecentCompletedSessionHandoffScopedKeyForUser(userId)];
 const recoveryKey=getScopedKeyForUser('quiz-completion-recovery',userId)+':'+canonical.id;
 // Failure to preserve recovery data must not remove the pending proposal.
 let archive:Array<{proposed:QuizSession;canonical:QuizSession;receivedAt:string}>=[];
 const rawArchive=safeLocalStorageGetItem(recoveryKey)??safeSessionStorageGetItem(recoveryKey);
 if(rawArchive){const parsed=JSON.parse(rawArchive);archive=Array.isArray(parsed)?parsed:[parsed];}
 if(!archive.some(x=>JSON.stringify([x.proposed,x.canonical])===JSON.stringify([proposed,canonical])))archive.push({proposed,canonical,receivedAt:new Date().toISOString()});
 if(!persistCriticalCompletedSessionPayload(userId,recoveryKey,JSON.stringify(archive)))throw Error('COMPLETION_RECOVERY_STORAGE_FULL');
 canonical=normalizeSession(canonical);
 const fenceKey=reconciliationFenceKey(userId,canonical.id);
 const previousFenceRaw=safeLocalStorageGetItem(fenceKey+':accepted')??safeLocalStorageGetItem(fenceKey);
 if(previousFenceRaw){
  const previous=normalizeSession(JSON.parse(previousFenceRaw) as QuizSession);
  if(previous.id!==canonical.id)throw Error('COMPLETION_FENCE_SCOPE_MISMATCH');
  // A delayed active response cannot revoke an already accepted terminal.
  if(isAcceptedCompletion(previous)&&!isAcceptedCompletion(canonical))canonical=previous;
 }
 // Active responses never write the terminal key, even if they read before
 // acceptance. All existing readers prefer that key; avoid duplicating the
 // full terminal in the active fence as well.
 const targetFenceKey=isAcceptedCompletion(canonical)?fenceKey+':accepted':fenceKey;
 const fenceValue=JSON.stringify(canonical);
 if(!writeCriticalLocalStorage(userId,targetFenceKey,fenceValue))throw Error('COMPLETION_FENCE_STORAGE_FULL');
 if(safeLocalStorageGetItem(targetFenceKey)!==fenceValue)throw Error('COMPLETION_FENCE_WRITE_UNCONFIRMED');
 for(const key of keys){
  const remaining=[...parseCompletedSessionsRaw(safeLocalStorageGetItem(key)),...parseCompletedSessionsRaw(safeSessionStorageGetItem(key))].filter(s=>!matches(s));
  const next=normalizeCompletedSessionList([...remaining,...(canonical.completedAt&&key!==getPendingCompletedSessionUploadsScopedKeyForUser(userId)?[canonical]:[])]);
  const value=JSON.stringify(next.map(compactSessionForStorage));
  if(!persistCriticalCompletedSessionPayload(userId,key,value))throw Error('COMPLETION_RECONCILIATION_STORAGE_FULL');
  // A successful local write must not leave a stale sessionStorage fallback.
  if(safeLocalStorageGetItem(key)===value)safeSessionStorageRemoveItem(key);
 }
 completedSessionsMemoryCache.delete(userId);completedSessionIdMemoryCache.delete(userId);
 if(canonical.completedAt)mergeCompletedQuestionHistoryFromSessionsForUser(userId,[canonical]);
 else {
  const current=loadCurrentSessionForUser(userId);
  if(!current||matches(current)){
   const recovered=mergeQuizSessionCopies(canonical,{...proposed,completedAt:undefined,completionReceipt:undefined});
   const next=current&&!current.completedAt?mergeQuizSessionCopies({...current,id:canonical.id},recovered):recovered;
   persistCriticalCompletedSessionPayload(userId,getScopedKeyForUser(CURRENT_SESSION_KEY,userId),JSON.stringify(compactSessionForStorage(next)));
  }
 }
 if(userId===getActiveStorageUser())window.dispatchEvent(new CustomEvent('completed-sessions-change',{detail:loadCompletedSessionsForUser(userId)}));
 broadcastCompletedStorageChange({userId,sessions:true,history:true,pending:true});
 return canonical;
}
