"use client";
import {useCallback,useEffect,useState} from 'react';
import {parsePublicDonors,type PublicDonor} from '@/lib/sponsorship/formal/public-donors.mjs';
import {parsePublicTotals, type PublicTotals} from '@/lib/sponsorship/formal/sponsorship-totals.mjs';
import {SponsorshipTotals} from '@/components/SponsorshipTotals';
export function SponsorshipPublicDonors(){
 const [totals,setTotals]=useState<PublicTotals|null>(null);
 const [rows,setRows]=useState<PublicDonor[]|null>(null),[error,setError]=useState(false);
 const load=useCallback(async()=>{const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);try{const r=await fetch('/api/sponsorship/donors',{cache:'no-store',signal:controller.signal});if(!r.ok)throw Error();const payload=await r.json();const parsed=parsePublicDonors(payload);if(!parsed)throw Error();setTotals(parsePublicTotals(payload.totals));setRows(parsed);setError(false);}catch{setError(true);setRows(null);setTotals(null);}finally{clearTimeout(timer);}},[]);
 useEffect(()=>{void load();},[load]);
 return <><SponsorshipTotals totals={totals} loading={rows===null&&!error}/><section className="donor-list-preview" aria-labelledby="public-donors-heading"><div className="donor-list-heading"><h2 id="public-donors-heading">贊助者名單</h2></div>{error?<p role="status">名單暫時無法載入，請稍後重試。<button onClick={()=>void load()}>重新載入</button></p>:rows===null?<p role="status">正在載入名單…</p>:rows.length===0?<p>目前沒有公開的贊助紀錄</p>:<ul>{rows.map(row=><li key={row.id}><strong>{row.displayName}</strong> <span>{row.amount===null?'金額不公開':`NT$ ${row.amount.toLocaleString('zh-TW')}`}</span></li>)}</ul>}<p>僅顯示經本人同意公開的正式贊助，最近最多 100 筆；不代表全部收入。</p></section></>;
}
