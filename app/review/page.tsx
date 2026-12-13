"use client";

import Link from "next/link";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import { WrongQuestionPdfExport } from "@/components/WrongQuestionPdfExport";
import { ReviewYearRangeFilter } from "@/components/ReviewYearRangeFilter";
import { CloudHistoryReadStatus } from "@/components/CloudHistoryReadStatus";
import {
  MANUAL_REVIEW_STATE_CHANGE_EVENT,
  ReviewNotebook,
  getUnresolvedReviewItems,
  readManualReviewStateForScope,
  useReviewCompletionThreshold,
  type ManualReviewState
} from "@/components/ReviewNotebook";
import { applyQuestionClassificationOverride, getQuestionBankBySubjectFilter } from "@/data/med1QuestionBank";
import { loadConfirmedQuestionClassificationOverrides } from "@/lib/cloudSync";
import { buildProgressBlocks } from "@/lib/progressMetrics";
import { buildNewQuizHref } from "@/lib/startSettingsUrl";
import {
  DEFAULT_REVIEW_YEAR_RANGE,
  filterReviewItemsByYear,
  normalizeReviewYearRange,
  type ReviewYearRange
} from "@/lib/reviewYearFilter";
import {
  buildLatestReviewAttemptMap,
  orderReviewItemsForNextRound
} from "@/lib/reviewQuestionOrder";
import {
  DEFAULT_QUIZ_SETTINGS,
  buildQuestionHistoryMap,
  getReviewQuestionItems,
} from "@/lib/quizAnalysis";
import { loadCompletedSessions, saveQuizSettings } from "@/lib/storage";
import {
  Question,
  QuestionClassificationOverride,
  QuizSession,
  QuizSettings,
  ReviewQuestionItem,
  SubjectName
} from "@/types/quiz";

function isPracticeReviewSession(session: QuizSession) {
  return (
    session.settings?.mode !== "simulation" &&
    session.settings?.mode !== "custom_paper" &&
    session.settings?.customPoolLabel !== "模擬考錯題庫" &&
    session.settings?.customPoolLabel !== "自訂卷錯題庫"
  );
}

const PRACTICE_REVIEW_POOL_LABELS = [
  "散題錯題庫",
  "散題錯題與沒信心題庫",
  "散題待複習題庫"
] as const;

function buildReviewCandidateQuestions(
  questions: Question[],
  sessions: QuizSession[],
  classificationOverrides: Record<string, QuestionClassificationOverride>
) {
  const historyMap = buildQuestionHistoryMap(sessions);
  const targetQuestionIds = new Set(
    Array.from(historyMap.values())
      .filter((history) => history.wrong > 0 || history.lowConfidence > 0)
      .map((history) => history.questionId)
  );

  if (targetQuestionIds.size === 0) return [];

  const merged = new Map<string, Question>();
  const addQuestion = (question?: Question) => {
    if (!question?.id || !targetQuestionIds.has(question.id) || merged.has(question.id)) return;
    merged.set(
      question.id,
      applyQuestionClassificationOverride(question, classificationOverrides[question.id])
    );
  };

  for (const question of questions) {
    addQuestion(question);
  }

  for (const session of sessions) {
    for (const question of session.generatedQuestions ?? []) {
      addQuestion(question);
    }

    for (const question of session.settings?.customQuestionPayload ?? []) {
      addQuestion(question);
    }
  }

  return Array.from(merged.values());
}

function buildPracticeReviewSettings(
  items: ReviewQuestionItem[],
  yearRange: ReviewYearRange,
  latestReviewAttemptByQuestionId: ReadonlyMap<string, string>
): QuizSettings {
  const orderedItems = orderReviewItemsForNextRound(items, latestReviewAttemptByQuestionId);
  const questionIds = orderedItems.map((item) => item.question.id);
  const normalizedYearRange = normalizeReviewYearRange(yearRange);
  const subjectFilters = Array.from(
    new Set(items.map((item) => item.question.subject))
  ) as SubjectName[];

  return {
    ...DEFAULT_QUIZ_SETTINGS,
    mode: "review",
    questionCount: Math.max(1, items.length),
    yearFrom: normalizedYearRange.yearFrom,
    yearTo: normalizedYearRange.yearTo,
    subjectFilter: subjectFilters.length === 1 ? subjectFilters[0] : "全部",
    subjectFilters,
    strictCustomQuestionPool: true,
    preserveCustomQuestionOrder: true,
    customQuestionIds: questionIds,
    customQuestionPayload: orderedItems.map((item) => item.question),
    customPoolLabel: "散題待複習題庫"
  };
}

function buildPracticeReviewUrlSettings(
  items: ReviewQuestionItem[],
  yearRange: ReviewYearRange,
  latestReviewAttemptByQuestionId: ReadonlyMap<string, string>
): QuizSettings {
  return {
    ...buildPracticeReviewSettings(items, yearRange, latestReviewAttemptByQuestionId),
    customQuestionPayload: undefined
  };
}

function loadReviewCompletedSessions() {
  return loadCompletedSessions({ includeFullLocalHistory: true });
}

export default function ReviewPage() {
  const [practiceItems, setPracticeItems] = useState<ReviewQuestionItem[]>([]);
  const [selectedSubjects, setSelectedSubjects] = useState<SubjectName[]>([]);
  const [selectedChapter, setSelectedChapter] = useState("");
  const [latestReviewAttemptByQuestionId, setLatestReviewAttemptByQuestionId] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [classificationOverrides, setClassificationOverrides] = useState<
    Record<string, QuestionClassificationOverride>
  >({});
  const [isFullscreenReview, setIsFullscreenReview] = useState(false);
  const [isFullscreenReviewVisible, setIsFullscreenReviewVisible] = useState(false);
  const [localHistoryVersion, setLocalHistoryVersion] = useState(0);
  const [reviewYearRange, setReviewYearRange] = useState<ReviewYearRange>(() => ({
    ...DEFAULT_REVIEW_YEAR_RANGE
  }));
  const [manualReviewState, setManualReviewState] = useState<ManualReviewState>(() =>
    readManualReviewStateForScope("practice-review", "guest")
  );
  const { user, syncVersion } = useAuth();
  const reviewCompletionThreshold = useReviewCompletionThreshold();
  const pageScrollYRef = useRef(0);
  const baseQuestions = useMemo(() => getQuestionBankBySubjectFilter("全部"), []);
  const allQuestions = useMemo(
    () =>
      baseQuestions.map((question) =>
        applyQuestionClassificationOverride(question, classificationOverrides[question.id])
      ),
    [baseQuestions, classificationOverrides]
  );

  useEffect(() => {
    void loadConfirmedQuestionClassificationOverrides(baseQuestions.map((question) => question.id))
      .then((overrides) => setClassificationOverrides(overrides))
      .catch(() => {
        // keep static classification if override fetch fails
      });
  }, [baseQuestions, syncVersion]);

  useEffect(() => {
    const sessions = loadReviewCompletedSessions();
    const practiceSessions = sessions.filter(isPracticeReviewSession);
    const reviewQuestions = buildReviewCandidateQuestions(
      allQuestions,
      practiceSessions,
      classificationOverrides
    );
    setPracticeItems(getReviewQuestionItems(reviewQuestions, practiceSessions, Number.MAX_SAFE_INTEGER));
    setLatestReviewAttemptByQuestionId(
      buildLatestReviewAttemptMap(sessions, PRACTICE_REVIEW_POOL_LABELS)
    );
  }, [allQuestions, classificationOverrides, syncVersion, localHistoryVersion, user?.id]);

  useEffect(() => {
    const refreshLocalHistory = () => setLocalHistoryVersion((version) => version + 1);
    window.addEventListener("completed-sessions-change", refreshLocalHistory);
    window.addEventListener("completed-question-history-change", refreshLocalHistory);
    return () => {
      window.removeEventListener("completed-sessions-change", refreshLocalHistory);
      window.removeEventListener("completed-question-history-change", refreshLocalHistory);
    };
  }, []);

  useEffect(() => {
    const userId = user?.id ?? "guest";
    setManualReviewState(readManualReviewStateForScope("practice-review", userId));

    if (typeof window === "undefined") return;
    const handleManualReviewStateChange = (event: Event) => {
      const detail = (event as CustomEvent<{ scope?: string; userId?: string }>).detail;
      if (detail?.scope && detail.scope !== "practice-review") return;
      if (detail?.userId && detail.userId !== userId) return;
      setManualReviewState(readManualReviewStateForScope("practice-review", userId));
    };

    window.addEventListener(MANUAL_REVIEW_STATE_CHANGE_EVENT, handleManualReviewStateChange);
    return () => {
      window.removeEventListener(MANUAL_REVIEW_STATE_CHANGE_EVENT, handleManualReviewStateChange);
    };
  }, [user?.id]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;

    if (!isFullscreenReview) {
      document.body.style.overflow = "";
      document.body.style.position = "";
      document.body.style.top = "";
      document.body.style.width = "";
      window.scrollTo(0, pageScrollYRef.current);
      return;
    }

    pageScrollYRef.current = window.scrollY;
    const previousOverflow = document.body.style.overflow;
    const previousPosition = document.body.style.position;
    const previousTop = document.body.style.top;
    const previousWidth = document.body.style.width;
    document.body.style.overflow = "hidden";
    document.body.style.position = "fixed";
    document.body.style.top = `-${pageScrollYRef.current}px`;
    document.body.style.width = "100%";

    return () => {
      document.body.style.overflow = previousOverflow;
      document.body.style.position = previousPosition;
      document.body.style.top = previousTop;
      document.body.style.width = previousWidth;
    };
  }, [isFullscreenReview]);

  useEffect(() => {
    if (!isFullscreenReview || typeof window === "undefined") {
      setIsFullscreenReviewVisible(false);
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      setIsFullscreenReviewVisible(true);
    });

    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [isFullscreenReview]);

  function handleStartPracticeReview(filteredItems: ReviewQuestionItem[]) {
    saveQuizSettings(
      buildPracticeReviewUrlSettings(
        filteredItems,
        reviewYearRange,
        latestReviewAttemptByQuestionId
      )
    );
  }

  const getPracticeReviewHref = useCallback(
    (items: ReviewQuestionItem[]) =>
      buildNewQuizHref(
        buildPracticeReviewUrlSettings(items, reviewYearRange, latestReviewAttemptByQuestionId)
      ),
    [latestReviewAttemptByQuestionId, reviewYearRange]
  );

  function handleCloseFullscreenReview() {
    setIsFullscreenReviewVisible(false);

    if (typeof window === "undefined") {
      setIsFullscreenReview(false);
      return;
    }

    window.setTimeout(() => {
      setIsFullscreenReview(false);
    }, 280);
  }

  function handleOpenFullscreenReview() {
    setIsFullscreenReview(true);
  }

  function handleSubjectsChange(subjects: SubjectName[]) {
    setSelectedSubjects(subjects);
    setSelectedChapter("");
  }

  // Use the same groups as progress practice. Keep options across year changes
  // so an empty intersection never falls back to a wider review pool.
  const chapters = useMemo(
    () => selectedSubjects.flatMap((subject) => {
      const wrongQuestions = practiceItems
        .filter((item) => item.question.subject === subject && item.history.wrong > 0)
        .map((item) => item.question);
      return buildProgressBlocks(wrongQuestions, []).map((block) => ({
        value: encodeURIComponent(block.key),
        label: selectedSubjects.length > 1 ? `${subject} · ${block.label}` : block.label,
        questionIds: block.questionIds
      }));
    }),
    [practiceItems, selectedSubjects]
  );
  const chapterIds = useMemo(() => {
    if (!selectedChapter) return null;
    return new Set(chapters.find((chapter) => chapter.value === selectedChapter)?.questionIds);
  }, [chapters, selectedChapter]);
  const chapterFilter = selectedChapter || chapters.length ? {
    value: selectedChapter,
    options: selectedChapter && !chapterIds?.size
      ? [...chapters, { value: selectedChapter, label: "此章節已無錯題" }]
      : chapters,
    onChange: setSelectedChapter,
    questionIds: chapterIds
  } : undefined;
  const scopedPracticeItems = useMemo(
    () => chapterIds ? practiceItems.filter((item) => chapterIds.has(item.question.id)) : practiceItems,
    [chapterIds, practiceItems]
  );
  const startLabel = selectedChapter
    ? "複習所選章節"
    : selectedSubjects.length ? "複習所選科目" : "複習全部科目";

  const allUnresolvedPracticeItems = useMemo(
    () => getUnresolvedReviewItems(scopedPracticeItems, manualReviewState, reviewCompletionThreshold),
    [manualReviewState, scopedPracticeItems, reviewCompletionThreshold]
  );
  const yearFilteredPracticeItems = useMemo(
    () => filterReviewItemsByYear(practiceItems, reviewYearRange),
    [practiceItems, reviewYearRange]
  );
  const unresolvedPracticeItems = useMemo(
    () => filterReviewItemsByYear(allUnresolvedPracticeItems, reviewYearRange),
    [allUnresolvedPracticeItems, reviewYearRange]
  );
  const reviewCount = unresolvedPracticeItems.length;
  const lowConfidenceCount = unresolvedPracticeItems.filter((item) => item.history.lowConfidence > 0).length;

  const pdfHistoryScope = useMemo(() => ({
    label: "散題歷次錯題",
    includesSession: isPracticeReviewSession,
    yearRange: reviewYearRange,
    subjects: selectedSubjects
  }), [reviewYearRange, selectedSubjects]);

  return (
    <main id="main-content" className="shell workspace-page">
      <CloudHistoryReadStatus />
      <section className="surface-card workspace-page-panel workspace-page-header p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="workspace-page-kicker">複習</p>
            <h1 className="workspace-page-title">錯題複習與沒信心題</h1>
            <p className="mt-2 text-sm text-slate-500">散題錯題與低信心題，依複習狀態接續安排。</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <WrongQuestionPdfExport questions={allQuestions} historyScope={pdfHistoryScope} />
          </div>
        </div>
      </section>

      <ReviewYearRangeFilter
        idPrefix="practice-review"
        value={reviewYearRange}
        onChange={setReviewYearRange}
        filteredCount={reviewCount}
        totalCount={allUnresolvedPracticeItems.length}
        poolLabel="散題待複習題庫"
        startAction={
          <Link
            href={reviewCount ? getPracticeReviewHref(unresolvedPracticeItems) : "#practice-review"}
            onClick={(event) => {
              if (unresolvedPracticeItems.length === 0) {
                event.preventDefault();
                return;
              }
              handleStartPracticeReview(unresolvedPracticeItems);
            }}
            aria-disabled={unresolvedPracticeItems.length === 0}
            className={`min-h-11 rounded-lg px-4 py-2 text-sm font-semibold transition ${
              unresolvedPracticeItems.length === 0
                ? "pointer-events-none bg-slate-200 text-slate-500"
                : "bg-brand-600 text-white hover:bg-brand-700"
            }`}
          >
            {selectedChapter ? "複習所選章節" : "複習全部科目"} · {unresolvedPracticeItems.length} 題
          </Link>
        }
      />

      <section className="saved-summary-strip mt-5" aria-label="待複習摘要">
        <article className="saved-summary-item">
          <p className="text-xs font-semibold text-slate-500">待複習</p>
          <p className="mt-1 text-xl font-semibold text-ink">{reviewCount} 題</p>
        </article>
        <article className="saved-summary-item">
          <p className="text-xs font-semibold text-slate-500">低信心</p>
          <p className="mt-1 text-xl font-semibold text-ink">{lowConfidenceCount} 題</p>
        </article>
      </section>

      <div className="mt-8 grid gap-8">
        <div id="practice-review" className="scroll-mt-24">
          <ReviewNotebook
            title="散題待複習題庫"
            description={selectedChapter
              ? "僅包含這個章節曾答錯的題目。"
              : "錯題和沒信心題分開整理；按開始複習會一起帶進同一回合。"}
            startLabel={startLabel}
            selectedSubjects={selectedSubjects}
            onSelectedSubjectsChange={handleSubjectsChange}
            chapterFilter={chapterFilter}
            getStartHref={getPracticeReviewHref}
            onStartReview={handleStartPracticeReview}
            items={yearFilteredPracticeItems}
            allQuestions={allQuestions}
            inlineQuestionReview
            manualEditScope="practice-review"
            completionThreshold={reviewCompletionThreshold}
            emptyMessage="這個年份區間目前沒有散題待複習題，可以調整上方年份。"
            headerAction={
              <button
                type="button"
                onClick={handleOpenFullscreenReview}
                className="inline-flex min-h-10 items-center justify-center rounded-lg bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-800 transition hover:bg-slate-200 sm:hidden"
                aria-label="開啟滿版待複習題"
                title="開啟滿版待複習題"
              >
                ⛶ 滿版模式
              </button>
            }
          />
        </div>
      </div>

      {isFullscreenReview && typeof document !== "undefined" ? createPortal(
        <div
          className={`fixed inset-0 z-[140] bg-[color:var(--bg-base)] transition-opacity duration-300 ease-out overscroll-none sm:hidden ${
            isFullscreenReviewVisible ? "opacity-100" : "opacity-0"
          }`}
        >
          <div
            className={`flex h-full flex-col transition-transform duration-300 ease-out ${
              isFullscreenReviewVisible ? "translate-y-0" : "translate-y-full"
            }`}
          >
            <div className="flex items-center justify-between gap-3 border-b px-4 py-3 shadow-sm border-[color:var(--line-soft)] bg-[color:var(--surface)] backdrop-blur">
              <div>
                <p className="text-xs font-semibold text-brand-700">滿版複習</p>
                <h2 className="text-lg font-bold text-ink">散題待複習題庫</h2>
              </div>
              <button
                type="button"
                onClick={handleCloseFullscreenReview}
                className="min-h-11 rounded-2xl bg-slate-100 px-4 py-2 text-sm font-semibold text-slate-800 transition hover:bg-slate-200"
              >
                返回頁面
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-0 py-0">
              <ReviewNotebook
                title="散題待複習題庫"
                description="手機滿版複習模式。看完可按右上角返回頁面。"
                startLabel={startLabel}
                selectedSubjects={selectedSubjects}
                onSelectedSubjectsChange={handleSubjectsChange}
                chapterFilter={chapterFilter}
                getStartHref={getPracticeReviewHref}
                onStartReview={handleStartPracticeReview}
                items={yearFilteredPracticeItems}
                allQuestions={allQuestions}
                inlineQuestionReview
                manualEditScope="practice-review"
                completionThreshold={reviewCompletionThreshold}
                emptyMessage="這個年份區間目前沒有散題待複習題，可以返回頁面調整年份。"
                fullscreenMobile
              />
            </div>
          </div>
        </div>,
        document.body
      ) : null}
    </main>
  );
}
