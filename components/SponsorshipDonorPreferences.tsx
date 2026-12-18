"use client";

import { useId, useState } from "react";
import { normalizeDonorDisplayName, normalizeDonorPreferences, MAX_DISPLAY_NAME_CODEPOINTS } from "@/lib/sponsorship/donor-projection.mjs";
import type { SandboxDonorPreferenceInput } from "@/lib/sponsorship/sandbox-ui.mjs";

type Preferences = { displayName: string | null; publishDisplayName: boolean; publishAmount: boolean };

/** A private, unsaved display preview. It never represents a donor-list record. */
export function SponsorshipDonorDraft({ preferences, amount, invalid, submitted = false }: {
  preferences: Preferences; amount: number | null; invalid: boolean; submitted?: boolean;
}) {
  const visible = preferences.publishDisplayName || preferences.publishAmount;
  return <div className="donor-draft" aria-live="polite" aria-atomic="true">
    <p className="donor-draft-label">{submitted ? "本次請求的顯示選擇 · 尚未收到儲存結果" : "名單顯示方式"}</p>
    {invalid ? <p>請填寫有效的名稱與金額。</p> : visible ? <div className="donor-draft-entry">
      <strong>{preferences.publishDisplayName ? preferences.displayName : "匿名支持者"}</strong>
      <span>{preferences.publishAmount && amount !== null ? `NT$ ${amount.toLocaleString("zh-TW")}` : "金額不公開"}</span>
    </div> : <p>不列入公開名單</p>}
    <small>名稱與金額僅依你勾選的項目公開。</small>
  </div>;
}

export function SponsorshipDonorPreferences({ amount, disabled = false, testOnly = false, saveWithCheckout = false, submitted = false, onChange }: {
  amount: number | null; disabled?: boolean; testOnly?: boolean; saveWithCheckout?: boolean; submitted?: boolean;
  onChange?: (preferences: SandboxDonorPreferenceInput | null) => void;
}) {
  const id = useId();
  const [anonymous, setAnonymous] = useState(true);
  const [displayName, setDisplayName] = useState("");
  const [publishDisplayName, setPublishDisplayName] = useState(false);
  const [publishAmount, setPublishAmount] = useState(false);
  let normalizedName = "";
  let nameInvalid = false;
  try { normalizedName = normalizeDonorDisplayName(displayName); }
  catch { nameInvalid = true; }
  const visibleName = !anonymous && publishDisplayName;
  let preferences: Preferences = { displayName: null, publishDisplayName: false, publishAmount };
  let invalid = visibleName && (nameInvalid || !normalizedName);
  if (!invalid) {
    try { preferences = normalizeDonorPreferences({ displayName: visibleName ? displayName : "", publishDisplayName: visibleName, publishAmount }); }
    catch { invalid = true; }
  }
  if (publishAmount && amount === null) invalid = true;

  function update(next: { anonymous: boolean; displayName: string; publishDisplayName: boolean; publishAmount: boolean }) {
    if (disabled) return;
    setAnonymous(next.anonymous); setDisplayName(next.displayName);
    setPublishDisplayName(next.publishDisplayName); setPublishAmount(next.publishAmount);
    try {
      const shareName = !next.anonymous && next.publishDisplayName;
      const normalized = normalizeDonorPreferences({ displayName: shareName ? next.displayName : "", publishDisplayName: shareName, publishAmount: next.publishAmount });
      onChange?.({ ...normalized, displayName: normalized.displayName ?? "" });
    } catch { onChange?.(null); }
  }
  const draft = { anonymous, displayName, publishDisplayName, publishAmount };
  function chooseAnonymous(value: boolean) {
    update({ ...draft, anonymous: value, ...(value ? { displayName: "", publishDisplayName: false } : {}) });
  }

  return <section className="donor-preferences" aria-labelledby={`${id}-heading`}>
    <div className="donor-preferences-heading"><h3 id={`${id}-heading`}>贊助名單要顯示什麼？</h3><span>{saveWithCheckout ? "建立訂單時儲存" : "公開設定"}</span></div>
    <p className="donor-preferences-note">預設不公開。只勾金額會顯示「匿名支持者」。</p>
    <fieldset className="donor-identity" disabled={disabled}>
      <legend>名單上的名字</legend>
      <label><input type="radio" name={`${id}-identity`} checked={anonymous} onChange={() => chooseAnonymous(true)} />匿名</label>
      <label><input type="radio" name={`${id}-identity`} checked={!anonymous} onChange={() => chooseAnonymous(false)} />使用暱稱</label>
    </fieldset>
    {!anonymous && <div className="donor-name-field">
      <label htmlFor={`${id}-name`}>暱稱</label>
      <input id={`${id}-name`} type="text" value={displayName} onChange={(event) => update({ ...draft, displayName: event.target.value })} maxLength={MAX_DISPLAY_NAME_CODEPOINTS * 2} autoComplete="off" spellCheck={false} disabled={disabled} placeholder="不必填本名" aria-invalid={nameInvalid} aria-describedby={`${id}-name-help`} />
      <small id={`${id}-name-help`}>{nameInvalid ? "暱稱最多 40 字，請移除換行或特殊控制字元。" : `${Array.from(normalizedName).length} / 40 字，不會自動填入姓名或 Email`}</small>
    </div>}
    <fieldset className="donor-consents" disabled={disabled}>
      <legend>想公開哪些資料？</legend>
      <label><input type="checkbox" checked={visibleName} onChange={(event) => update({ ...draft, publishDisplayName: event.target.checked })} disabled={anonymous || (!publishDisplayName && (nameInvalid || !normalizedName))} /><span>我同意公開暱稱</span></label>
      <label><input type="checkbox" checked={publishAmount} onChange={(event) => update({ ...draft, publishAmount: event.target.checked })} /><span>我同意公開贊助金額</span></label>
    </fieldset>
    <SponsorshipDonorDraft preferences={preferences} amount={amount} invalid={invalid} submitted={submitted} />
    {testOnly && <p className="donor-preferences-note">非正式付款不會列入公開贊助名單或收入。</p>}
    {(submitted || saveWithCheckout) && <p className="donor-preview-only">{submitted ? "這些選擇已隨本次請求送出，是否已儲存以伺服器回覆為準。重試只會重送同一筆請求，請勿另建付款。" : "目前尚未儲存。建立訂單時會一併儲存這些選擇；可在自己的訂單中分別撤回名稱或金額公開同意。非正式付款的選擇不會用於公開名單。"}</p>}
  </section>;
}
