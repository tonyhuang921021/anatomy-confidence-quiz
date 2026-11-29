import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { compactQuestionForStorage, compactSessionForStorage, normalizeSessions } from "@/lib/storage";
import { isSupabaseRecoveryMode } from "@/lib/supabase/recoveryMode";
import { shouldProtectExistingCompletedSession } from "@/lib/quizSessionSyncSafety";
import { buildSimulationPaperScoreRow } from "@/lib/simulationPaperStats";
import {
  mergeQuizSessionProgressPayload,
  buildQuizSessionProgressPayload,
  hasQuizSessionDefinitionChanged,
  omitHeavySessionPayload,
  type QuizSessionProgressPayload
} from "@/lib/quizSessionCheckpoint";
import { Attempt, Question, QuizSession } from "@/types/quiz";

type QuizSessionRow = {
  id: string;
  user_id: string;
  subject: string;
  mode?: string | null;
  session_name?: string | null;
  question_count?: number | null;
  correct_count?: number | null;
  wrong_count?: number | null;
  average_confidence?: number | null;
  started_at: string;
  completed_at: string | null;
  session_payload?: Partial<QuizSession> | null;
  progress_payload?: QuizSessionProgressPayload | null;
  updated_at?: string | null;
};

type QuizSessionAttemptRow = {
  session_id: string;
  user_id: string;
  question_order: number;
  question_id: string;
  selected_answer: string;
  correct_answer: string;
  is_correct: boolean;
  confidence: number | null;
  error_type?: string | null;
  answered_at: string;
  source_mode?: string | null;
  subject_snapshot?: string | null;
  chapter_snapshot?: string | null;
  section_snapshot?: string | null;
};

type QuizSessionSyncRequestBody = {
  sessions?: unknown[];
  activeCheckpoint?: unknown;
};

type QuizSessionDeleteRequestBody = {
  sessionId?: unknown;
};

type ServiceSupabaseClient = any;

const MAX_SYNC_SESSIONS = 80;
const MAX_SYNC_ATTEMPTS = 2000;

function isCompletedQuizSessionRow(
  row: Pick<QuizSessionRow, "completed_at" | "session_payload">
) {
  return Boolean(row.completed_at || row.session_payload?.completedAt);
}

function getServiceSupabaseClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceRoleKey) {
    return null;
  }

  return createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  });
}

function getBearerToken(request: NextRequest) {
  const authorization = request.headers.get("authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
}

function namespaceSessionIdForUser(userId: string, sessionId: string) {
  const prefix = `user-${userId}:`;
  return sessionId.startsWith(prefix) ? sessionId : `${prefix}${sessionId}`;
}

function canonicalizeSessionsForUser(userId: string, sessions: QuizSession[]) {
  return sessions.map((session) => ({
    ...session,
    id: namespaceSessionIdForUser(userId, session.id)
  }));
}

function sessionUpdatedAtValueForCloud(session: QuizSession) {
  const values = [
    session.startedAt,
    session.completedAt,
    ...session.attempts.map((attempt) => attempt.answeredAt)
  ].filter((value): value is string => Boolean(value));

  return values.sort().at(-1) ?? new Date().toISOString();
}

function calculateAverageConfidence(attempts: Attempt[]) {
  if (attempts.length === 0) return null;
  const average = attempts.reduce((sum, attempt) => sum + attempt.confidence, 0) / attempts.length;
  return Math.round(average * 100) / 100;
}

function compactQuestionForCloud(question: Question): Question {
  return compactQuestionForStorage(question);
}

function buildSessionPayloadForCloud(
  session: QuizSession,
  options: { includeAttempts?: boolean } = {}
): Partial<QuizSession> {
  const compacted = compactSessionForStorage(session);
  const generatedQuestions = (compacted.generatedQuestions ?? []).map(compactQuestionForCloud);
  const includeAttempts = options.includeAttempts ?? true;
  const shouldRetainGeneratedQuestions =
    generatedQuestions.length > 0 &&
    (session.settings?.mode === "custom_paper" ||
      session.settings?.mode === "simulation" ||
      generatedQuestions.some((question) => question.sourceType !== "MOEX_PAST_EXAM"));

  return {
    settings: compacted.settings,
    questionOrder: compacted.questionOrder,
    optionEliminationMap: compacted.optionEliminationMap,
    examQuestionFlags: compacted.examQuestionFlags,
    examSessionSync: compacted.examSessionSync,
    answerEdits: compacted.answerEdits,
    simulationElapsedSeconds: compacted.simulationElapsedSeconds,
    simulationTimerDurationSeconds: compacted.simulationTimerDurationSeconds,
    scoreRevisions: compacted.scoreRevisions,
    generatedQuestions: shouldRetainGeneratedQuestions ? generatedQuestions : undefined,
    currentQuestionIndex: session.completedAt ? undefined : compacted.currentQuestionIndex,
    isReviewingAnswer: session.completedAt ? undefined : compacted.isReviewingAnswer,
    attempts: includeAttempts && compacted.attempts.length > 0 ? compacted.attempts : undefined
  };
}

function buildSessionRowForCloud(
  userId: string,
  session: QuizSession,
  options: { includeAttemptsInPayload?: boolean } = {}
): QuizSessionRow {
  const correctCount = session.attempts.filter((attempt) => attempt.isCorrect).length;
  const wrongCount = session.attempts.length - correctCount;
  const includeAttemptsInPayload =
    options.includeAttemptsInPayload ?? Boolean(session.completedAt);

  return {
    id: session.id,
    user_id: userId,
    subject: session.subject,
    mode: session.settings?.mode ?? null,
    session_name:
      session.settings?.sessionName ??
      session.settings?.customPaperName ??
      session.settings?.customPoolLabel ??
      null,
    question_count: session.questionOrder?.length ?? session.generatedQuestions?.length ?? session.attempts.length,
    correct_count: correctCount,
    wrong_count: wrongCount,
    average_confidence: calculateAverageConfidence(session.attempts),
    started_at: session.startedAt,
    completed_at: session.completedAt ?? null,
    updated_at: sessionUpdatedAtValueForCloud(session),
    progress_payload: buildQuizSessionProgressPayload(session),
    session_payload: buildSessionPayloadForCloud(session, {
      includeAttempts: includeAttemptsInPayload
    })
  };
}

function buildActiveSessionDefinitionRow(
  row: QuizSessionRow,
  existing?: QuizSessionRow
): QuizSessionRow {
  return {
    ...row,
    correct_count: existing?.correct_count ?? 0,
    wrong_count: existing?.wrong_count ?? 0,
    average_confidence: existing?.average_confidence ?? null,
    updated_at: existing?.updated_at ?? row.started_at,
    progress_payload: existing?.progress_payload ?? row.progress_payload
  };
}

function mapAttemptToCloudRow(userId: string, session: QuizSession, attempt: Attempt, index: number): QuizSessionAttemptRow {
  const generatedQuestion =
    session.generatedQuestions?.find((question) => question.id === attempt.questionId) ?? null;

  return {
    session_id: session.id,
    user_id: userId,
    question_order: index,
    question_id: attempt.questionId,
    selected_answer: attempt.selectedAnswer,
    correct_answer: attempt.correctAnswer,
    is_correct: attempt.isCorrect,
    confidence: attempt.confidence,
    error_type: attempt.errorType ?? null,
    answered_at: attempt.answeredAt,
    source_mode: session.settings?.mode ?? null,
    subject_snapshot: generatedQuestion?.subject ?? null,
    chapter_snapshot: generatedQuestion?.chapter ?? null,
    section_snapshot: generatedQuestion?.section ?? null
  };
}

function dedupeSessionRows(rows: QuizSessionRow[]) {
  const deduped = new Map<string, QuizSessionRow>();
  for (const row of rows) deduped.set(row.id, row);
  return Array.from(deduped.values());
}

function dedupeSessionAttemptRows(rows: QuizSessionAttemptRow[]) {
  const deduped = new Map<string, QuizSessionAttemptRow>();
  for (const row of rows) deduped.set(`${row.session_id}::${row.question_order}`, row);
  return Array.from(deduped.values());
}

async function storeSimulationPaperScores(
  supabase: ServiceSupabaseClient,
  sessions: QuizSession[]
) {
  const rows = sessions
    .map(buildSimulationPaperScoreRow)
    .filter((row): row is NonNullable<typeof row> => Boolean(row));
  if (rows.length === 0) return;

  try {
    const { error } = await supabase
      .from("simulation_paper_scores")
      .upsert(rows, {
        onConflict: "session_id"
      });
    if (error) throw error;
  } catch (error) {
    // Public score statistics are best effort and must never block quiz history sync.
    console.warn("[simulation-paper-stats] write skipped", error);
  }
}

function getAttemptRowUploadSignature(row: QuizSessionAttemptRow) {
  return [
    row.question_id,
    row.selected_answer,
    row.correct_answer,
    row.is_correct ? "1" : "0",
    row.confidence,
    row.error_type ?? "",
    row.answered_at,
    row.source_mode ?? "",
    row.subject_snapshot ?? "",
    row.chapter_snapshot ?? "",
    row.section_snapshot ?? ""
  ].join("|");
}

async function fetchExistingAttemptSignatureMap(
  supabase: ServiceSupabaseClient,
  userId: string,
  sessionIds: string[]
) {
  if (sessionIds.length === 0) return new Map<string, string>();

  const { data, error } = await supabase
    .from("quiz_session_attempts")
    .select(
      "session_id, question_order, question_id, selected_answer, correct_answer, is_correct, confidence, error_type, answered_at, source_mode, subject_snapshot, chapter_snapshot, section_snapshot"
    )
    .eq("user_id", userId)
    .in("session_id", sessionIds);

  if (error) throw error;

  return new Map(
    ((data ?? []) as QuizSessionAttemptRow[]).map((row) => [
      `${row.session_id}::${row.question_order}`,
      getAttemptRowUploadSignature(row)
    ])
  );
}

function answerEditConflictMetadata(
  error: { code?: string; message?: string },
  activeCheckpoint: boolean,
  completedPayload: boolean
) {
  const message = error.code === "P0001" ? error.message : undefined;
  const reason = message === "QUESTION_MISMATCH" ||
    message === "SESSION_DISCARDED" ||
    message === "BASELINE_CONFLICT" ? message : "other";
  const stage = activeCheckpoint ? "active-checkpoint" :
    completedPayload ? "completion-payload" : "session-sync";
  return { reason, stage };
}

function formatError(error: unknown) {
  const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : typeof error === "object" && error && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";

  if (code === "42P01") {
    return "雲端作答紀錄資料表尚未建立完整，請先套用資料庫 migration。";
  }

  return message || "作答紀錄雲端同步失敗。";
}

async function getAuthedUser(request: NextRequest, supabase: ServiceSupabaseClient) {
  const accessToken = getBearerToken(request);
  if (!accessToken) {
    return { userId: "", error: NextResponse.json({ ok: false, message: "請先登入。" }, { status: 401 }) };
  }

  const { data, error } = await supabase.auth.getUser(accessToken);
  if (error || !data.user?.id) {
    return { userId: "", error: NextResponse.json({ ok: false, message: "登入驗證失敗。" }, { status: 401 }) };
  }

  return { userId: data.user.id, error: null };
}

export async function POST(request: NextRequest) {
  if (isSupabaseRecoveryMode()) {
    return NextResponse.json(
      { ok: false, message: "雲端同步暫時維護中，先保存在本機。" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const supabase = getServiceSupabaseClient();
  if (!supabase) {
    return NextResponse.json(
      { ok: false, message: "Supabase 尚未設定，作答紀錄會先留在本機。" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { userId, error } = await getAuthedUser(request, supabase);
  if (error) return error;

  try {
    const body = (await request.json().catch(() => null)) as QuizSessionSyncRequestBody | null;
    const inputSessions = Array.isArray(body?.sessions) ? body.sessions.slice(0, MAX_SYNC_SESSIONS) : [];
    let sessions = canonicalizeSessionsForUser(userId, normalizeSessions(inputSessions as QuizSession[]));
    if(sessions.some(s=>s.answerEdits && (!s.id.startsWith(`user-${userId}:`) || s.id.slice(`user-${userId}:`.length).startsWith("user-"))))return NextResponse.json({ok:false,code:"OWNER_MISMATCH"},{status:403});
    if (sessions.some(session => session.examSessionSync !== undefined)) {
      return NextResponse.json({ ok:false, message:"仿真作答需要版本化交易承接；舊同步不會覆寫。", code:"EXAM_CHECKPOINT_REQUIRED" }, {status:409,headers:{"Cache-Control":"no-store"}});
    }
    const attemptCount = sessions.reduce((sum, session) => sum + session.attempts.length, 0);

    if (sessions.length === 0) {
      return NextResponse.json(
        { ok: false, message: "沒有可同步的作答紀錄。" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    if (attemptCount > MAX_SYNC_ATTEMPTS) {
      return NextResponse.json(
        { ok: false, message: "單次同步紀錄過多，會保留在本機分批補傳。" },
        { status: 413, headers: { "Cache-Control": "no-store" } }
      );
    }

    const edited=sessions.filter(s=>s.answerEdits);
    let editedCount=0;
    const canonicalSessions:QuizSession[]=[];
    if(edited.length){
      if(process.env.QUIZ_ANSWER_EDITS_ENABLED!=="true")return NextResponse.json({ok:false,code:"ANSWER_EDIT_SYNC_DISABLED"},{status:503});
      for(const s of edited){
        const {data,error}=await supabase.rpc("sync_quiz_answer_edits",{p_owner:userId,p_row:buildSessionRowForCloud(userId,s,{includeAttemptsInPayload:true}),p_admit:process.env.QUIZ_ANSWER_EDITS_ADMISSION_ENABLED!=="false"});
        if(error){
          console.warn("quiz_answer_edit_conflict",answerEditConflictMetadata(error,body?.activeCheckpoint===true,Boolean(s.completedAt)));
          return NextResponse.json({ok:false,code:"ANSWER_EDIT_CONFLICT",message:formatError(error)},{status:409});
        }
        if(data?.conflict==="ENROLLMENT_PAUSED")return NextResponse.json({ok:false,code:data.conflict,message:"暫停接入新的仿國考回合；作答仍保留在本機，請稍後同步。",acceptedCanonicalSessions:canonicalSessions},{status:409,headers:{"Cache-Control":"no-store"}});
        if(data?.conflict)return NextResponse.json({ok:false,code:data.conflict,canonicalSessions:[data.canonical],acceptedCanonicalSessions:canonicalSessions},{status:409,headers:{"Cache-Control":"no-store"}});
        canonicalSessions.push(data as QuizSession);
        // Scores come only from the accepted canonical state, never the rejected snapshot.
        await storeSimulationPaperScores(supabase,normalizeSessions([data as QuizSession]));
        editedCount++;
      }
      sessions=sessions.filter(s=>!s.answerEdits);
      if(!sessions.length)return NextResponse.json({ok:true,uploadedSessions:editedCount,canonicalSessions},{headers:{"Cache-Control":"no-store"}});
    }
    const activeCheckpoint = body?.activeCheckpoint === true;
    const rows = dedupeSessionRows(
      sessions.map((session) =>
        buildSessionRowForCloud(userId, session, {
          includeAttemptsInPayload: !activeCheckpoint || Boolean(session.completedAt)
        })
      )
    );
    const protectedCompletedSessionIds = new Set<string>();
    const discardedSessionIds = new Set<string>();
    const existingActiveSessionIds = new Set<string>();
    const sessionsRequiringFullPayloadIds = new Set<string>();
    const existingActiveRowsById = new Map<string, QuizSessionRow>();

    if (rows.length > 0) {
      const { data, error: existingError } = await supabase
        .from("quiz_sessions")
        .select("id, subject, mode, completed_at, correct_count, wrong_count, average_confidence, started_at, session_payload, progress_payload, updated_at")
        .eq("user_id", userId)
        .in("id", rows.map((row) => row.id));

      if (existingError) throw existingError;

      const incomingRowsById = new Map(rows.map((row) => [row.id, row] as const));
      for (const existingRow of (data ?? []) as QuizSessionRow[]) {
        if (existingRow.mode === "discarded") {
          discardedSessionIds.add(existingRow.id);
          continue;
        }
        const incomingRow = incomingRowsById.get(existingRow.id);
        if(existingRow.session_payload?.answerEdits){
          const canonical={...mergeQuizSessionProgressPayload(existingRow.session_payload,existingRow.progress_payload),id:existingRow.id,subject:existingRow.subject,startedAt:existingRow.started_at,completedAt:existingRow.completed_at??undefined};
          return NextResponse.json({ok:false,code:"ANSWER_EDIT_REVISION_REQUIRED",canonicalSessions:[canonical]},{status:409,headers:{"Cache-Control":"no-store"}});
        }

        if (
          incomingRow &&
          shouldProtectExistingCompletedSession(
            {
              completedAt: existingRow.completed_at,
              payloadCompletedAt: existingRow.session_payload?.completedAt,
              correctCount: existingRow.correct_count,
              wrongCount: existingRow.wrong_count,
              payloadAttemptCount: existingRow.session_payload?.attempts?.length,
              updatedAt: existingRow.updated_at
            },
            {
              completedAt: incomingRow.completed_at,
              payloadCompletedAt: incomingRow.session_payload?.completedAt,
              correctCount: incomingRow.correct_count,
              wrongCount: incomingRow.wrong_count,
              payloadAttemptCount: incomingRow.session_payload?.attempts?.length,
              updatedAt: incomingRow.updated_at
            }
          )
        ) {
          protectedCompletedSessionIds.add(existingRow.id);
        } else if (!isCompletedQuizSessionRow(existingRow)) {
          existingActiveSessionIds.add(existingRow.id);
          existingActiveRowsById.set(existingRow.id, existingRow);
          if (
            hasQuizSessionDefinitionChanged(
              existingRow.session_payload,
              incomingRowsById.get(existingRow.id)?.session_payload
            )
          ) {
            sessionsRequiringFullPayloadIds.add(existingRow.id);
          }
        }
      }
    }

    const safeSessions = sessions.filter(
      (session) =>
        !discardedSessionIds.has(session.id) &&
        !protectedCompletedSessionIds.has(session.id)
    );
    const safeRows = rows.filter(
      (row) =>
        !discardedSessionIds.has(row.id) &&
        !protectedCompletedSessionIds.has(row.id)
    );
    const scoreSummarySessions = sessions.filter(
      (session) => !discardedSessionIds.has(session.id) && !protectedCompletedSessionIds.has(session.id)
    );

    if (safeRows.length === 0) {
      await storeSimulationPaperScores(supabase, scoreSummarySessions);
      return NextResponse.json(
        { ok: true, uploadedSessions: 0, uploadedAttempts: 0 },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (activeCheckpoint) {
      const fullRows = safeRows.filter(
        (row) =>
          !existingActiveSessionIds.has(row.id) ||
          sessionsRequiringFullPayloadIds.has(row.id)
      );
      if (fullRows.length > 0) {
        const { error: sessionError } = await supabase
          .from("quiz_sessions")
          .upsert(
            fullRows.map((row) =>
              buildActiveSessionDefinitionRow(row, existingActiveRowsById.get(row.id))
            ),
            { onConflict: "id" }
          );
        if (sessionError) throw sessionError;
      }
    } else {
      const { error: sessionError } = await supabase
        .from("quiz_sessions")
        .upsert(safeRows, { onConflict: "id" });
      if (sessionError) throw sessionError;
    }

    let attemptRows = dedupeSessionAttemptRows(
      safeSessions.flatMap((session) =>
        session.attempts.map((attempt, index) => mapAttemptToCloudRow(userId, session, attempt, index))
      )
    );

    if (attemptRows.length > 0) {
      const existingAttemptSignatures = await fetchExistingAttemptSignatureMap(
        supabase,
        userId,
        Array.from(new Set(attemptRows.map((row) => row.session_id)))
      );
      attemptRows = attemptRows.filter((row) => {
        const existingSignature = existingAttemptSignatures.get(`${row.session_id}::${row.question_order}`);
        return existingSignature !== getAttemptRowUploadSignature(row);
      });
    }

    if (attemptRows.length > 0) {
      const { error: attemptError } = await supabase
        .from("quiz_session_attempts")
        .upsert(attemptRows, { onConflict: "session_id,question_order" });

      if (attemptError) throw attemptError;
    }

    if (activeCheckpoint) {
      for (const row of safeRows) {
        const { error: sessionError } = await supabase
          .from("quiz_sessions")
          .update(omitHeavySessionPayload(row))
          .eq("id", row.id)
          .eq("user_id", userId)
          .is("completed_at", null);
        if (sessionError) throw sessionError;
      }
    }

    await storeSimulationPaperScores(supabase, scoreSummarySessions);

    return NextResponse.json(
      { ok: true, uploadedSessions: safeRows.length, uploadedAttempts: attemptRows.length, canonicalSessions },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (syncError) {
    return NextResponse.json(
      { ok: false, message: formatError(syncError) },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function DELETE(request: NextRequest) {
  if (isSupabaseRecoveryMode()) {
    return NextResponse.json(
      { ok: false, message: "雲端同步維護中，暫時不能刪除進行中測驗。" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const supabase = getServiceSupabaseClient();
  if (!supabase) {
    return NextResponse.json(
      { ok: false, message: "Supabase 尚未設定，暫時不能刪除雲端測驗。" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { userId, error } = await getAuthedUser(request, supabase);
  if (error) return error;

  try {
    const body = (await request.json().catch(() => null)) as QuizSessionDeleteRequestBody | null;
    const rawSessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    if (!rawSessionId || rawSessionId.length > 180) {
      return NextResponse.json(
        { ok: false, message: "缺少有效的進行中測驗編號。" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const sessionId = namespaceSessionIdForUser(userId, rawSessionId);
    const { error: deleteError } = await supabase
      .from("quiz_sessions")
      .update({
        mode: "discarded",
        session_name: null,
        question_count: 0,
        session_payload: { discardedAt: new Date().toISOString() },
        updated_at: new Date().toISOString()
      })
      .eq("id", sessionId)
      .eq("user_id", userId)
      .is("completed_at", null);

    if (deleteError) throw deleteError;

    return NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (deleteError) {
    return NextResponse.json(
      { ok: false, message: formatError(deleteError) },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
