"use client";

import { useCallback, useEffect, useState } from "react";

import type { QuestionOrderMode } from "@/types/quiz";
export type { QuestionOrderMode } from "@/types/quiz";

const QUESTION_ORDER_MODE_STORAGE_KEY = "anatomy-confidence-practice-order-mode";
const FREE_PREDICTION_STORAGE_KEY = "anatomy-confidence-free-prediction-mode";

function readStoredMode(defaultMode: QuestionOrderMode, allowPrediction: boolean): QuestionOrderMode {
  try {
    if (allowPrediction && window.localStorage.getItem(FREE_PREDICTION_STORAGE_KEY) === "prediction") return "prediction";
    const storedMode = window.localStorage.getItem(QUESTION_ORDER_MODE_STORAGE_KEY);
    return storedMode === "recent" || storedMode === "unseen"
      ? storedMode
      : defaultMode;
  } catch {
    return defaultMode;
  }
}

export function useQuestionOrderMode(defaultMode: QuestionOrderMode = "recent", allowPrediction = false) {
  const [mode, setModeState] = useState<QuestionOrderMode>(defaultMode);

  useEffect(() => {
    setModeState(readStoredMode(defaultMode, allowPrediction));

    const handleStorage = (event: StorageEvent) => {
      if (event.key === QUESTION_ORDER_MODE_STORAGE_KEY || (allowPrediction && event.key === FREE_PREDICTION_STORAGE_KEY)) {
        setModeState(readStoredMode(defaultMode, allowPrediction));
      }
    };

    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [defaultMode, allowPrediction]);

  const setMode = useCallback((nextMode: QuestionOrderMode) => {
    if (nextMode === "prediction" && !allowPrediction) return;
    setModeState(nextMode);
    try {
      if (nextMode === "prediction") {
        if (allowPrediction) window.localStorage.setItem(FREE_PREDICTION_STORAGE_KEY, "prediction");
      } else {
        window.localStorage.setItem(QUESTION_ORDER_MODE_STORAGE_KEY, nextMode);
        if (allowPrediction) window.localStorage.removeItem(FREE_PREDICTION_STORAGE_KEY);
      }
    } catch {
      // Keep the in-memory choice when browser storage is unavailable.
    }
  }, [allowPrediction]);

  return {
    mode,
    setMode,
    prioritizeUnseen: mode === "unseen"
  };
}

type QuestionOrderModeControlProps = {
  mode: QuestionOrderMode;
  onChange: (mode: QuestionOrderMode) => void;
  className?: string;
  compact?: boolean;
  recentDescription?: string;
  allowPrediction?: boolean;
};

const MODE_DESCRIPTION: Record<QuestionOrderMode, string> = {
  recent: "每 3–4 題穿插 1 題近年複習，其餘先出沒做過的題目。",
  unseen: "不分年份，先做完沒做過的題目，再複習做過的題目。",
  prediction: "依你的答題紀錄與考題難度，優先練習可能答錯的新題，適時複習錯題。"
};

export function QuestionOrderModeControl({
  mode,
  onChange,
  className = "",
  compact = false,
  recentDescription,
  allowPrediction = false
}: QuestionOrderModeControlProps) {
  return (
    <div className={`${compact ? "grid content-start gap-2" : "flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"} ${className}`}>
      <div className="min-w-0">
        <p className={compact ? "text-xs font-semibold text-slate-500" : "text-sm font-semibold text-ink"}>做題順序</p>
        {compact ? null : (
          <p className="mt-1 text-sm leading-6 text-slate-500">{mode === "recent" && recentDescription ? recentDescription : MODE_DESCRIPTION[mode]}</p>
        )}
      </div>
      <div
        role="group"
        aria-label="選擇做題順序"
        className={`grid w-full shrink-0 ${allowPrediction ? "grid-cols-3" : "grid-cols-2"} gap-1 rounded-lg bg-slate-100 p-1 ${compact ? "" : "sm:w-auto"}`}
      >
        <button
          type="button"
          aria-pressed={mode === "unseen"}
          onClick={() => onChange("unseen")}
          className={`min-h-10 whitespace-nowrap rounded-md ${allowPrediction ? "px-1.5" : "px-4"} py-2 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 ${
            mode === "unseen"
              ? "bg-brand-600 text-white shadow-sm"
              : "text-slate-600 hover:bg-white/70 hover:text-ink"
          }`}
        >
          未做優先
        </button>
        <button
          type="button"
          aria-pressed={mode === "recent"}
          onClick={() => onChange("recent")}
          className={`min-h-10 whitespace-nowrap rounded-md ${allowPrediction ? "px-1.5" : "px-4"} py-2 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 ${
            mode === "recent"
              ? "bg-brand-600 text-white shadow-sm"
              : "text-slate-600 hover:bg-white/70 hover:text-ink"
          }`}
        >
          近年穿插
        </button>
        {allowPrediction && (
          <button
            type="button"
            aria-pressed={mode === "prediction"}
            onClick={() => onChange("prediction")}
            className={"min-h-10 whitespace-nowrap rounded-md px-1.5 py-2 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 " +
              (mode === "prediction" ? "bg-brand-600 text-white shadow-sm" : "text-slate-600 hover:bg-white/70 hover:text-ink")}
          >
            錯題預測
          </button>
        )}
      </div>
      {compact ? (
        <p className="text-xs leading-5 text-slate-500">{mode === "recent" && recentDescription ? recentDescription : MODE_DESCRIPTION[mode]}</p>
      ) : null}
    </div>
  );
}
