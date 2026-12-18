"use client";
import {useCallback,useEffect,useState} from 'react';
import {parsePublicDonors,type PublicDonor} from '@/lib/sponsorship/formal/public-donors.mjs';
export function SponsorshipPublicDonors(){
 const [rows,setRows]=useState<PublicDonor[]|null>(null),[error,setError]=useState(false);
 const load=useCallback(async()=>{const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);try{const r=await fetch('/api/sponsorship/donors',{cache:'no-store',signal:controller.signal});if(!r.ok)throw Error();const parsed=parsePublicDonors(await r.json());if(!parsed)throw Error();setRows(parsed);setError(false);}catch{setError(true);setRows(null);}finally{clearTimeout(timer);}},[]);
 useEffect(()=>{void load();},[load]);
 return <section className="donor-list-preview" aria-labelledby="public-donors-heading"><div className="donor-list-heading"><h2 id="public-donors-heading">贊助者名單</h2></div>{error?<p role="status">名單暫時無法載入，請稍後重試。<button onClick={()=>void load()}>重新載入</button></p>:rows===null?<p role="status">正在載入名單…</p>:rows.length===0?<p>目前沒有公開的贊助紀錄</p>:<ul>{rows.map(row=><li key={row.id}><strong>{row.displayName}</strong> <span>{row.amount===null?'金額不公開':`NT$ ${row.amount.toLocaleString('zh-TW')}`}</span></li>)}</ul>}<p>僅顯示經本人同意公開的正式贊助，最近最多 100 筆；不代表全部收入。</p></section>;
}
