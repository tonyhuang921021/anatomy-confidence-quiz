"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent, PointerEvent } from "react";
import styles from "./HoldToEndButton.module.css";

const HOLD_MS = 1500;

type Props = {
  disabled: boolean;
  onComplete: () => void;
};

export function HoldToEndButton({ disabled, onComplete }: Props) {
  const [holding, setHolding] = useState(false);
  const pointer = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const complete = useRef(onComplete);
  const isDisabled = useRef(disabled);

  useEffect(() => {
    complete.current = onComplete;
    isDisabled.current = disabled;
  }, [onComplete, disabled]);

  const cancel = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    pointer.current = null;
    setHolding(false);
  }, []);

  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) cancel();
    };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      pointer.current = null;
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cancel]);

  function start(event: PointerEvent<HTMLButtonElement>) {
    if (disabled || !event.isPrimary || event.button !== 0 || pointer.current !== null) return;
    pointer.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Lost or unavailable capture must never allow a delayed submission.
      cancel();
      return;
    }
    setHolding(true);
    timer.current = setTimeout(() => {
      if (pointer.current !== event.pointerId || isDisabled.current) return cancel();
      cancel();
      complete.current();
    }, HOLD_MS);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    if (pointer.current !== event.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) cancel();
  }

  function end(event: PointerEvent<HTMLButtonElement>) {
    if (pointer.current === event.pointerId) cancel();
  }

  function activate(event: MouseEvent<HTMLButtonElement>) {
    // A regular touch/mouse click is deliberately a no-op. Keyboard and
    // assistive-technology activation have an explicit confirmation instead.
    if (disabled || event.detail !== 0 || pointer.current !== null) return;
    if (window.confirm("確定要結束測驗嗎？")) complete.current();
  }

  return (
    <button
      type="button"
      className={styles.button}
      data-holding={holding ? "true" : "false"}
      disabled={disabled}
      aria-label="結束測驗，長按 1.5 秒，鍵盤操作可確認結束"
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onPointerLeave={end}
      onBlur={cancel}
      onClick={activate}
      onContextMenu={event => event.preventDefault()}
    >
      <svg className={styles.ring} viewBox="0 0 32 32" aria-hidden="true">
        <circle className={styles.track} cx="16" cy="16" r="12" />
        <circle className={styles.progress} cx="16" cy="16" r="12" pathLength="100"
          transform="rotate(-90 16 16)" />
        <rect className={styles.stop} x="12.5" y="12.5" width="7" height="7" rx="1.5" />
      </svg>
      <span className={styles.text}>
        <span className={styles.label}>長按結束</span>
        <span className={styles.hint}>{holding ? "放開取消" : "1.5 秒"}</span>
      </span>
    </button>
  );
}
