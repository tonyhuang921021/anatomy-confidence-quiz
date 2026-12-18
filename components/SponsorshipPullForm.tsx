"use client";
import Link from "next/link";
import {useEffect,useRef,useState} from "react";
import {getSupabaseBrowserClient} from "@/lib/supabase/client";
import {SponsorshipDonorPreferences} from "@/components/SponsorshipDonorPreferences";
import {parseSupportAmount} from "@/lib/sponsorship/support-policy.mjs";
import {pullSession,SponsorshipPullReturn,validPullOrder} from "@/components/SponsorshipPullReturn";
type Preferences={displayName:string|null;publishDisplayName:boolean;publishAmount:boolean};
type Pending={requestKey:string;orderId?:string};
const storageKey=(owner:string)=>'oen-pull-production:'+owner;
function readPending(owner:string):Pending|null{const value=sessionStorage.getItem(storageKey(owner));if(!value)return null;const r=JSON.parse(value);if(typeof r.requestKey!=='string'||! /^[A-Za-z0-9_-]{8,100}$/.test(r.requestKey)||(r.orderId!==undefined&&!validPullOrder(r.orderId)))throw Error('原訂單暫存無法辨識，請聯絡客服確認，勿重新付款。');return {requestKey:r.requestKey,...(r.orderId?{orderId:r.orderId}:{})};}
export function SponsorshipPullForm(){
 const [owner,setOwner]=useState<string|null>(null),[ready,setReady]=useState(false),[pending,setPending]=useState<Pending|null>(null);
 const [value,setValue]=useState('100'),[terms,setTerms]=useState(false),[preferences,setPreferences]=useState<Preferences|null>({displayName:null,publishDisplayName:false,publishAmount:false});
 const [workerOnline,setWorkerOnline]=useState(false),[healthChecked,setHealthChecked]=useState(false);
 const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[storageBlocked,setStorageBlocked]=useState(false);
 const running=useRef(false),generation=useRef(0),request=useRef<AbortController|null>(null);
 const amount=parseSupportAmount(value);const locked=busy||!!pending||!ready||storageBlocked;
 useEffect(()=>{const client=getSupabaseBrowserClient();let alive=true;
  const reset=(id:string|null)=>{generation.current++;request.current?.abort();running.current=false;if(!alive)return;setBusy(false);setOwner(id);setReady(false);setPending(null);setStorageBlocked(false);setTerms(false);setMessage('');if(id){try{setPending(readPending(id));}catch(e){setStorageBlocked(true);setMessage(e instanceof Error?e.message:'無法安全保留訂單，請勿送出。');}}setReady(true);};
  if(!client){reset(null);return;}
  const {data}=client.auth.onAuthStateChange((_event,session)=>{if(_event==='INITIAL_SESSION'||_event==='SIGNED_IN'||_event==='SIGNED_OUT')reset(session?.user.id??null);});
  return()=>{alive=false;generation.current++;request.current?.abort();data.subscription.unsubscribe();};
 },[]);
 useEffect(()=>{
  setWorkerOnline(false);setHealthChecked(false);
  if(!owner)return;
  const c=new AbortController();
  const timeout=setTimeout(()=>{c.abort();setHealthChecked(true);},8000);
  void pullSession(owner).then(async session=>{
   const res=await fetch('/api/sponsorship/health',{headers:{Authorization:'Bearer '+session.access_token},cache:'no-store',signal:c.signal});
   const data=res.ok?await res.json():null;
   if(!c.signal.aborted)setWorkerOnline(data?.workerOnline===true);
  }).catch(()=>{}).finally(()=>{clearTimeout(timeout);if(!c.signal.aborted)setHealthChecked(true);});
  return()=>{c.abort();clearTimeout(timeout);};
 },[owner,ready]);
 async function submit(){
  if(running.current||!owner||!ready||storageBlocked||(!pending&&(!workerOnline||amount===null||!terms||!preferences)))return;
  running.current=true;setBusy(true);setMessage('');const current=generation.current;let sent=false;
  const p=pending??{requestKey:crypto.randomUUID()};const controller=new AbortController();request.current=controller;const timeout=setTimeout(()=>controller.abort(),15000);
  try{
   const session=await pullSession(owner);if(generation.current!==current)return;
   // Save the idempotency key BEFORE dispatch. Never persist tokens, amount or personal preferences.
   sessionStorage.setItem(storageKey(owner),JSON.stringify(p));setPending(p);
   sent=true;const response=await fetch('/api/sponsorship/checkout',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token},body:JSON.stringify(pending?{requestKey:p.requestKey}:{requestKey:p.requestKey,amount,termsAccepted:true,termsVersion:'2026-11-12',preferences:{...preferences,displayName:preferences?.displayName??''}}),cache:'no-store',signal:controller.signal});
   const r=await response.json();if(generation.current!==current)return;
   if((response.status===202||response.ok)&&r.environment==='production'&&validPullOrder(r.orderId)){const next={requestKey:p.requestKey,orderId:r.orderId};sessionStorage.setItem(storageKey(owner),JSON.stringify(next));setPending(next);return;}
   throw Error(response.status===401||response.status===403?'請登入原付款帳號，再恢復原請求。':'原請求尚未確認，請恢復原請求，不要重新建立訂單。');
  }catch(e){if(generation.current===current){if(!sent){setStorageBlocked(true);setMessage(e instanceof Error?e.message:'無法安全保留訂單。');}else setMessage('請求結果尚待確認。已保留原請求編號，只能恢復原請求，不會另建訂單。');}}
  finally{clearTimeout(timeout);if(generation.current===current){running.current=false;setBusy(false);}}
 }
 if(pending?.orderId&&owner)return <main className="shell sponsorship-page support-page"><SponsorshipPullReturn key={owner+pending.orderId} ownerId={owner} orderId={pending.orderId}/></main>;
 return <main id="main-content" className="shell sponsorship-page support-page">
  <div className="breadcrumb"><Link href="/sponsorship">贊助與支出</Link> / 贊助方式</div>
  <section className="support support-form" aria-labelledby="support-title">
   <h1 id="support-title">贊助題庫</h1><p>謝謝你願意分擔主機和資料庫的費用。刷題和複習一樣免費。</p>
   {ready&&!owner&&<p>請先登入題庫，再回來贊助。</p>}
   {owner&&!healthChecked&&<p role="status">正在確認付款服務…</p>}
   {owner&&healthChecked&&!workerOnline&&<p role="status">付款暫不可用。若你已經付款，仍可查詢原訂單。</p>}
   <fieldset disabled={locked}><legend>贊助金額（新台幣）</legend>
    <div className="amounts">{[100,300,500].map(n=><button type="button" key={n} className={value===String(n)?"selected":""} aria-pressed={value===String(n)} onClick={()=>setValue(String(n))}>NT$ {n}</button>)}</div>
    <label htmlFor="pull-amount">或輸入其他金額</label>
    <div className="input-wrap"><span aria-hidden="true">NT$</span><input id="pull-amount" inputMode="numeric" value={value} aria-describedby="pull-amount-note" aria-invalid={amount===null} onChange={e=>setValue(e.target.value)}/></div>
    <small id="pull-amount-note">每筆至少 NT$ 100，只能填整數。</small>
   </fieldset>
   <details className="pull-privacy"><summary>公開設定（預設不公開）</summary><SponsorshipDonorPreferences key={owner??'signed-out'} amount={amount} disabled={locked} onChange={setPreferences}/></details>
   <div className="terms-consent"><label htmlFor="pull-terms"><input id="pull-terms" type="checkbox" checked={terms} disabled={locked} onChange={e=>setTerms(e.target.checked)}/><span>我已閱讀並同意贊助條款、隱私政策與退款政策</span></label>
    <p><Link href="/sponsorship/terms" target="_blank" rel="noopener noreferrer">閱讀完整條款（另開分頁）</Link></p></div>
   <button type="button" className="checkout pull-primary" disabled={busy||!owner||!ready||storageBlocked||(!pending&&(!workerOnline||!terms||!preferences||amount===null))} onClick={()=>void submit()}>{pending?'恢復原付款請求':busy?'準備中…':'準備安全付款頁'}</button>
   <p className="safe-note">下一步會前往應援。本站不收集信用卡資料。</p>
   {message&&<p role="status">{message}</p>}
   {pending&&<p>請查詢原請求，不需要再付一次。</p>}
  </section>
  <Link className="back" href="/sponsorship">← 回到贊助與支出</Link>
 </main>;
}
