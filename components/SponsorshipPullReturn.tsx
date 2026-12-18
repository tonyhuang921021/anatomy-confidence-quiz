"use client";
import Link from "next/link";
import {useCallback,useEffect,useRef,useState} from "react";
import {getSupabaseBrowserClient} from "@/lib/supabase/client";
export const validPullOrder=(id:string)=>/^support_[A-Za-z0-9_-]{8,64}$/.test(id);
export function safePullCheckout(value:unknown):string|null {
 if(typeof value!=="string")return null;
 try{const u=new URL(value);return u.origin==='https://sinjmed.oen.tw'&&/^\/checkout\/[A-Za-z0-9]{27}$/.test(u.pathname)&&!u.search&&!u.hash&&!u.username&&!u.password?u.href:null;}catch{return null;}
}
export async function pullSession(ownerId?:string){const client=getSupabaseBrowserClient();const result=client?await client.auth.getSession():null;const session=result?.data.session;if(!session||result?.error||(ownerId&&session.user.id!==ownerId))throw Error('請登入原付款帳號，再查詢這筆訂單。');return session;}
const checkoutStates=new Set(['queued','leased','dispatching','uncertain','completed','expired','manual_review']);
const paymentMessages:Record<string,string>={verified_paid:'付款成功，謝謝你支持題庫！',failed:'這筆付款未完成。',cancelled:'這筆付款已取消。',refund_pending:'退款處理中。',partial_refund:'後端已確認部分退款。',refunded:'後端已確認退款。'};
export function SponsorshipPullReturn({orderId,ownerId,failed=false,returned=false}:{orderId:string;ownerId?:string;failed?:boolean;returned?:boolean}){
 const [message,setMessage]=useState(failed?'付款頁回報未完成，仍需查詢實際訂單結果。':'正在查詢訂單，回到此頁不代表付款成功。');
 const [confirmed,setConfirmed]=useState(false);
 const [busy,setBusy]=useState(false),[checkoutUrl,setCheckoutUrl]=useState<string|null>(null),[round,setRound]=useState(0);
 const active=useRef<AbortController|null>(null),inFlight=useRef(false),boundOwnerRef=useRef(ownerId);
 const start=useCallback(()=>{if(!inFlight.current)setRound(x=>x+1);},[]);
 useEffect(()=>{
  if(!validPullOrder(orderId)){setMessage('訂單編號無效。');return;}
  const controller=new AbortController();active.current=controller;let timer:ReturnType<typeof setTimeout>|undefined;const deadline=Date.now()+90000;let boundOwner=ownerId??boundOwnerRef.current;
  const hardStop=setTimeout(()=>{controller.abort();setBusy(false);inFlight.current=false;setCheckoutUrl(null);setMessage('已等待 90 秒。請稍後查詢同一筆訂單，勿重新建立或重複付款。');},90000);
  const finish=()=>{clearTimeout(hardStop);inFlight.current=false;setBusy(false);};
  async function poll(){
   if(controller.signal.aborted)return;
   inFlight.current=true;setBusy(true);setCheckoutUrl(null);
   try{
    const session=await pullSession(boundOwner);boundOwner??=session.user.id;boundOwnerRef.current=boundOwner;
    if(controller.signal.aborted)return;
    const response=await fetch('/api/sponsorship/status?orderId='+encodeURIComponent(orderId),{headers:{Authorization:'Bearer '+session.access_token},cache:'no-store',signal:controller.signal});
    if(!response.ok)throw Error(response.status===401||response.status===403?'請登入原付款帳號。':'暫時無法查詢，請稍後查詢同一筆訂單，勿重複付款。');
    const r=await response.json();if(controller.signal.aborted)return;
    if(r.environment!=='production'||r.orderId!==orderId||!checkoutStates.has(r.checkoutState)||typeof r.workerOnline!=='boolean'||typeof r.state!=='string')throw Error('訂單回應尚未確認，請勿重複付款。');
    setCheckoutUrl(null);
    if(r.checkoutState==='manual_review'){setMessage('此筆訂單需要人工複核，目前不能確認最終付款結果，請勿重複付款。');finish();return;}
    if(paymentMessages[r.state]){
     if(['verified_paid','failed','cancelled','refunded','partial_refund'].includes(r.state)&&boundOwner){
      try{const key='oen-pull-production:'+boundOwner;const stored=JSON.parse(sessionStorage.getItem(key)??'null');if(stored?.orderId===orderId)sessionStorage.removeItem(key);}catch{}
     }
     setConfirmed(r.state==='verified_paid');setMessage(paymentMessages[r.state]);finish();return;
    }
    if(['uncertain','expired'].includes(r.checkoutState)){
     setMessage(r.checkoutState==='expired'?'付款頁準備已逾時或連結已過期，請先確認原訂單，不要直接再建立新單。':'原請求結果尚待確認，請勿重複建立或付款；請稍後查詢同一訂單。');finish();return;
    }
    if(r.checkoutState==='completed'){
     if(returned||failed){
      setMessage('正在等應援確認結果，請不要重複付款。');
      if(Date.now()<deadline)timer=setTimeout(()=>void poll(),2000);
      return;
     }
     const url=safePullCheckout(r.checkoutUrl);if(!url)throw Error('付款連結尚未確認，請勿重複建立訂單。');
     setCheckoutUrl(url);setMessage('安全付款頁已準備好。此時尚未確認付款，請按下方按鈕繼續。');finish();return;
    }
    setMessage(r.workerOnline?'付款頁準備中，請保留此頁，不要重複送出。':'付款服務暫時離線；原訂單仍在等待，不會另建訂單。最多等候 90 秒。');
    if(Date.now()<deadline)timer=setTimeout(()=>void poll(),2000);
   }catch(e){if(!controller.signal.aborted){setCheckoutUrl(null);setMessage(e instanceof Error?e.message:'暫時無法確認。');finish();}}
  }
  void poll();return()=>{controller.abort();clearTimeout(hardStop);if(timer)clearTimeout(timer);inFlight.current=false;};
 },[orderId,ownerId,round,returned,failed]);
 async function continueCheckout(){if(!checkoutUrl)return;try{await pullSession(boundOwnerRef.current);const url=safePullCheckout(checkoutUrl);if(url)window.location.assign(url);}catch(e){setCheckoutUrl(null);setMessage(e instanceof Error?e.message:'請重新登入。');}}
 return <section className="support support-form pull-result" aria-label="贊助訂單狀態"><h2>贊助訂單狀態</h2><p className={confirmed?"pull-success":undefined} role="status" aria-live="polite">{message}</p>{checkoutUrl&&<button type="button" className="checkout pull-primary" onClick={()=>void continueCheckout()}>繼續至應援安全付款頁</button>}{!confirmed&&<><button type="button" className="pull-secondary" disabled={busy||!validPullOrder(orderId)} onClick={start}>查詢同一筆訂單</button><p>重新查詢不會建立新訂單。</p></>}<Link href="/sponsorship">返回贊助說明</Link></section>;
}
