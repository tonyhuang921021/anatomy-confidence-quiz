"use client";

import Link from "next/link";
import { Heart } from "lucide-react";
import { useState } from "react";
import { monthlyLedger } from "@/lib/sponsorship/monthly-ledger.mjs";
import expenses from "@/lib/sponsorship/expenses.json";
import { SponsorshipInformation } from "@/components/SponsorshipInformation";
import { SponsorshipPublicDonors } from "@/components/SponsorshipPublicDonors";
import { SponsorshipTotals } from "@/components/SponsorshipTotals";
import { SponsorshipDonorListPreview } from "@/components/SponsorshipDonorListPreview";

const money = (amount: number) => `US$ ${amount.toFixed(2)}`;
const twd = (amount: number) => `NT$ ${(amount * expenses.conversion.rate).toLocaleString("zh-TW", {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
const records = [...expenses.records].sort((a, b) => b.date.localeCompare(a.date));

export function SponsorshipPage({paymentEnabled=false, totalsPreview=false}:{paymentEnabled?:boolean;totalsPreview?:boolean}) {
  const [provider, setProvider] = useState("all");
  const months = monthlyLedger(records.filter(r => provider === "all" || r.vendor === provider));

  return (
    <main id="main-content" className="shell sponsorship-page">
      <div className="breadcrumb"><Link href="/">首頁</Link> / 贊助與支出 {!paymentEnabled&&<span className="preview-label">付款尚未開放</span>}</div>
      <section className="donor-first" aria-label="贊助者名單">{paymentEnabled?<SponsorshipPublicDonors/>:<>{totalsPreview&&<SponsorshipTotals totals={{grossCents:123400,netCents:118000,netComplete:true,currency:'TWD'}} preview/>}<SponsorshipDonorListPreview/></>}</section>
      <SponsorshipInformation />
      <section className="support-entry" aria-label="贊助說明與入口">
        <Link className="support-entry-button" href="/sponsorship/support">前往填寫贊助 <span aria-hidden="true">→</span></Link>
        <p className="entry-note">自願支持網站維運，並選擇名稱與金額的公開方式。</p>

      <section className="intro">
        <div><p className="eyebrow">SUPPORT &amp; TRANSPARENCY</p><h1>讓這個練習空間，<br />繼續陪你準備國考。</h1><p className="lead">網站背後有主機、資料庫與持續維護的開銷。<br className="desktop" />在這裡查看每月帳單，再決定是否支持。</p><p className="free-service-note">醫師一階國考刷題與複習，原有功能維持免費。<br />贊助不提供額外功能、內容或權限。</p></div>
        <div className="intro-mark" aria-hidden="true"><Heart size={54} strokeWidth={1} /></div>
      </section>
      <div className="preview-note"><span className="dot" /><p>下方列的是主機與資料庫的共用帳單，可能包含其他服務的費用。</p></div>
      </section>
      <details className="ledger-accordion" id="expense-information">
        <summary><span><span className="ledger-summary-title">每月帳單</span><span className="ledger-summary-note">主機與資料庫 · 更新於 {expenses.asOf.replaceAll("-", "/")}</span></span><span className="accordion-symbol" aria-hidden="true">＋</span></summary>
        <div className="ledger">
        <section aria-labelledby="expense-title">
          <div className="section-heading"><h2 id="expense-title">帳單明細</h2></div>
          <p className="section-description">每月只加總已確認的付款，收到退款時再從當月扣掉。台幣金額按臺灣銀行 {expenses.conversion.quotedAt.slice(0, 16)} 的美元即期賣出匯率 {expenses.conversion.rate} 估算，未計入銀行匯差和海外手續費。</p>
          <p className="section-description"><a href={expenses.conversion.source} target="_blank" rel="noopener noreferrer">臺灣銀行匯率來源 ↗</a></p>
          <div className="filters" role="group" aria-label="篩選供應商">{[["all", "全部"], ["Vercel", "Vercel 主機"], ["Supabase", "Supabase 資料庫"]].map(([value, label]) => <button key={value} className={`filter ${provider === value ? "active" : ""}`} aria-pressed={provider === value} onClick={() => setProvider(value)}>{label}</button>)}</div>
          <div aria-live="polite">{months.map(({month, cents, rows}) => (
            <section key={month} aria-label={month}>
              <div className="section-heading"><h3>{month.replace("-", " 年 ")} 月{month === expenses.asOf.slice(0, 7) ? `（截至 ${Number(expenses.asOf.slice(8))} 日）` : ""}</h3><strong>{money(cents / 100)}</strong></div>
              {rows.map(r => <article key={`${r.vendor}-${r.date}-${r.status}`} className="expense">
            <div className="vendor-mark" aria-hidden="true">{r.vendor === "Vercel" ? "▲" : "ϟ"}</div>
            <div><h3>{r.vendor} · {r.vendor === "Vercel" ? "網站主機" : "資料庫"}</h3><p>{r.status === "refunded" ? "退款" : r.status === "paid" ? "付款" : "開票"}日期 {r.date}</p>{r.period && <p>方案期間 {r.period}</p>}{"usagePeriod" in r && r.usagePeriod && <p>用量期間 {r.usagePeriod}</p>}{r.detail && <p>{r.detail}</p>}<p className="scope">{r.vendor === "Vercel" ? "團隊帳單" : "組織帳單"}</p></div>
            <div className="cost"><strong>{twd(r.amount)}</strong><small>{money(r.amount)}</small><span className="status">{r.status === "refunded" ? "已退款" : r.status === "paid" ? "已付款" : "已付款 · 站長確認"}</span></div>
          </article>)}
            </section>
          ))}</div>
          <p className="ledger-foot">為了保護個資，這裡不公開憑證圖片或檔案。</p>
        </section>
        <section className="disclosure" aria-labelledby="disclosure-title"><h2 id="disclosure-title">帳單常見問題</h2>
          <details open><summary>這些錢都是題庫花的嗎？</summary><p>Vercel 按團隊收費，Supabase 按組織收費。兩張帳單都沒有單獨列出題庫分攤的金額。</p></details>
          <details><summary>為什麼 2026 年 6 月的 Supabase 帳單寫的是發票日期？</summary><p>站長已確認這筆 25 美元的費用付清了，但只查得到 6 月 7 日的開票日期。</p></details>
        </section>
      </div></details>
      <footer>一階醫師國考刷題測驗 · 贊助與支出{!paymentEnabled&&<><br /><span>付款尚未開放</span></>}</footer>
    </main>
  );
}
