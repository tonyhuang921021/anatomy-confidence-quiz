import {createFormalStore} from './formal-store.mjs';
const S='sponsorship_production_private';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER=/^support_[A-Za-z0-9_-]{8,64}$/;
const validOrder=id=>{if(!ORDER.test(id||''))throw Error('INVALID_ORDER');};
const validLease=x=>{validOrder(x.orderId);if(!UUID.test(x.leaseToken||''))throw Error('INVALID_LEASE');};
const validWorker=id=>{if(!/^[A-Za-z0-9_-]{1,64}$/.test(id||''))throw Error('INVALID_WORKER');};
/** Dedicated connection only; do not share it with an independently-used base store.
 * All DB timestamps/fences are server-side. Native grants must separate web vs worker.
 * No arbitrary SQL or worker methods may be exposed to user-controlled RPC calls. */
export function createPullStore(client){
 if(typeof window!=='undefined'||typeof client?.query!=='function')throw Error('SERVER_ONLY');
 let tail=Promise.resolve();const serial=fn=>{const p=tail.then(fn);tail=p.catch(()=>{});return p;};
 const q=(sql,args)=>client.query(sql,args);
 const tx=async fn=>{await q('BEGIN');try{const r=await fn();await q('COMMIT');return r;}catch(e){await q('ROLLBACK');throw e;}};
 // Reuse exact base reserve validation and quota under our outer transaction.
 const nested=createFormalStore({query:(sql,args)=>q(sql==='BEGIN'?'SAVEPOINT pull_reserve':sql==='COMMIT'?'RELEASE SAVEPOINT pull_reserve':sql==='ROLLBACK'?'ROLLBACK TO SAVEPOINT pull_reserve':sql,args)});
 const online=async workerId=>(await q(`select exists(select 1 from ${S}.worker_heartbeat where ready and seen_at>clock_timestamp()-interval '45 seconds' ${workerId?'and worker_id=$1':''}) as online`,workerId?[workerId]:[])).rows[0].online;
 const hint=async id=>q(`insert into ${S}.reconciliation_queue(order_id) values($1) on conflict(order_id) do update set generation=${S}.reconciliation_queue.generation+1,due_at=now(),updated_at=now()`,[id]);
 const lock=async id=>{const o=(await q(`select * from ${S}.orders where order_id=$1 for update`,[id])).rows[0];if(!o)return null;const j=(await q(`select *,lease_expires_at>clock_timestamp() as lease_valid,expires_at>clock_timestamp() as queue_valid from ${S}.checkout_jobs where order_id=$1 for update`,[id])).rows[0];return {o,j};};
 const uncertain=async id=>{await q(`update ${S}.checkout_jobs set state='uncertain',lease_token=null,lease_expires_at=null,updated_at=now() where order_id=$1`,[id]);await q(`update ${S}.orders set state='uncertain',updated_at=now() where order_id=$1 and state in ('reserved','pending')`,[id]);await hint(id);};
 const sweep=async()=>{
  const rows=(await q(`select order_id from ${S}.checkout_jobs where (state in ('queued','leased') and expires_at<=clock_timestamp()) or (state='started' and lease_expires_at<=clock_timestamp()) order by order_id limit 100`)).rows;
  let n=0;for(const {order_id:id} of rows){const r=await lock(id);if(!r?.j)continue;const j=r.j;if(j.state==='started'&&!j.lease_valid){await uncertain(id);n++;}else if(['queued','leased'].includes(j.state)&&!j.queue_valid){await q(`update ${S}.checkout_jobs set state='expired',lease_token=null,lease_expires_at=null,updated_at=now() where order_id=$1`,[id]);n++;}}
  return n;
 };
 const api={durable:true,environment:'production',
 async heartbeat({workerId,ready}){validWorker(workerId);if(typeof ready!=='boolean')throw Error('INVALID_HEARTBEAT');await q(`insert into ${S}.worker_heartbeat(worker_id,ready,seen_at) values($1,$2,clock_timestamp()) on conflict(worker_id) do update set ready=excluded.ready,seen_at=excluded.seen_at`,[workerId,ready]);},
 async isWorkerReady(){return online();},
 async reserveCheckout(x){const ttl=x.ttlSeconds??120;if(!Number.isSafeInteger(ttl)||ttl<10||ttl>300)throw Error('INVALID_TTL');return tx(async()=>{
  if(!await online())throw Error('WORKER_OFFLINE');
  const r=await nested.reserve(x);
  // Lock order first, then job; conflicts never reset a previous attempt or deadline.
  const o=(await q(`select * from ${S}.orders where order_id=$1 for update`,[r.order.orderId])).rows[0];
  if(!o.checkout_id&&o.state==='reserved'&&!o.requires_review)await q(`insert into ${S}.checkout_jobs(order_id,expires_at) values($1,clock_timestamp()+$2*interval '1 second') on conflict do nothing`,[o.order_id,ttl]);
  const j=(await q(`select state from ${S}.checkout_jobs where order_id=$1`,[o.order_id])).rows[0];
  if(!j&&!o.checkout_id)throw Error('RECONCILIATION_REQUIRED');
  return {...r,checkoutState:j?.state??'completed',workerOnline:true};
 });},
 async getCheckoutJob(ownerId,id){validOrder(id);if(!UUID.test(ownerId||''))throw Error('INVALID_OWNER');const r=(await q(`select o.order_id,o.state,o.checkout_id,o.checkout_expires_at,case when o.requires_review then 'manual_review' when j.state in ('queued','leased') and j.expires_at<=clock_timestamp() then 'expired' when j.state='started' and j.lease_expires_at<=clock_timestamp() then 'uncertain' when j.state='started' then 'dispatching' else j.state end as checkout_state from ${S}.orders o left join ${S}.checkout_jobs j using(order_id) where o.owner_id=$1 and o.order_id=$2`,[ownerId,id])).rows[0];return r?{orderId:r.order_id,state:r.state,checkoutState:r.checkout_state??(r.checkout_id?'completed':'uncertain'),checkoutId:r.checkout_id,checkoutExpiresAt:r.checkout_expires_at==null?null:Number(r.checkout_expires_at),workerOnline:await online()}:null;},
 async getCheckoutByRequest(ownerId,requestKey){if(!UUID.test(ownerId||'')||!/^[A-Za-z0-9_-]{8,100}$/.test(requestKey||''))throw Error('INVALID_REQUEST');const r=(await q(`select o.order_id,o.state,o.checkout_id,o.checkout_expires_at,case when o.requires_review then 'manual_review' when j.state in ('queued','leased') and j.expires_at<=clock_timestamp() then 'expired' when j.state='started' and j.lease_expires_at<=clock_timestamp() then 'uncertain' when j.state='started' then 'dispatching' else j.state end as checkout_state from ${S}.orders o left join ${S}.checkout_jobs j using(order_id) where o.owner_id=$1 and o.request_key=$2`,[ownerId,requestKey])).rows[0];return r?{orderId:r.order_id,state:r.state,checkoutState:r.checkout_state??(r.checkout_id?'completed':'uncertain'),checkoutId:r.checkout_id,checkoutExpiresAt:r.checkout_expires_at==null?null:Number(r.checkout_expires_at),workerOnline:await online()}:null;},
 async claimCheckout({workerId,leaseToken,leaseSeconds=30,onlyOrderId=null}){validWorker(workerId);if(onlyOrderId!==null)validOrder(onlyOrderId);if(!UUID.test(leaseToken||'')||!Number.isSafeInteger(leaseSeconds)||leaseSeconds<10||leaseSeconds>120)throw Error('INVALID_LEASE');return tx(async()=>{
  if(onlyOrderId===null)await sweep();if(!await online(workerId))return null;
  // Order first prevents inversion with completion, webhook hints and reconciliation.
  const o=(await q(`select o.order_id,o.amount,o.currency,o.idempotency_key from ${S}.orders o join ${S}.checkout_jobs j using(order_id) where j.state in ('queued','leased') and j.started_at is null and j.expires_at>clock_timestamp() and (j.lease_expires_at is null or j.lease_expires_at<=clock_timestamp()) and o.checkout_id is null and o.state='reserved' and not o.requires_review and ($1::text is null or o.order_id=$1) order by j.expires_at,o.order_id for update of o skip locked limit 1`,[onlyOrderId])).rows[0];if(!o)return null;
  const r=await q(`update ${S}.checkout_jobs set state='leased',worker_id=$2,lease_token=$3,lease_expires_at=clock_timestamp()+$4*interval '1 second',attempts=attempts+1,updated_at=now() where order_id=$1 and state in ('queued','leased') and started_at is null and expires_at>clock_timestamp() and (lease_expires_at is null or lease_expires_at<=clock_timestamp()) returning order_id`,[o.order_id,workerId,leaseToken,leaseSeconds]);
  return r.rows.length?{orderId:o.order_id,amount:o.amount,currency:o.currency,idempotencyKey:o.idempotency_key,leaseToken}:null;
 });},
 async markCheckoutStarted(x){validLease(x);return tx(async()=>{const r=await lock(x.orderId);if(!r?.j||r.j.state!=='leased'||r.j.lease_token!==x.leaseToken||!r.j.lease_valid||!r.j.queue_valid||r.o.checkout_id||r.o.state!=='reserved'||r.o.requires_review||!await online(r.j.worker_id))return false;await q(`update ${S}.checkout_jobs set state='started',started_at=clock_timestamp(),updated_at=now() where order_id=$1`,[x.orderId]);return true;});},
 async completeCheckout(x){validLease(x);if(!/^[A-Za-z0-9]{27}$/.test(x.checkoutId||'')||!Number.isSafeInteger(x.checkoutExpiresAt))throw Error('INVALID_CHECKOUT');return tx(async()=>{const r=await lock(x.orderId);if(!r?.j||r.j.state!=='started'||r.j.lease_token!==x.leaseToken||!r.j.lease_valid)return false;if(r.o.checkout_id&&r.o.checkout_id!==x.checkoutId)throw Error('ORDER_CONFLICT');await q(`update ${S}.orders set checkout_id=$2,checkout_expires_at=$3,state=case when state in ('reserved','uncertain') then 'pending' else state end,updated_at=now() where order_id=$1`,[x.orderId,x.checkoutId,x.checkoutExpiresAt]);await hint(x.orderId);await q(`update ${S}.checkout_jobs set state='completed',lease_token=null,lease_expires_at=null,updated_at=now() where order_id=$1`,[x.orderId]);return true;});},
 async markCheckoutUncertain(x){validLease(x);return tx(async()=>{const r=await lock(x.orderId);if(!r?.j||r.j.state!=='started'||r.j.lease_token!==x.leaseToken)return false;await uncertain(x.orderId);return true;});},
 async sweepCheckout(){return tx(sweep);}
 };
 for(const k of Object.keys(api))if(typeof api[k]==='function'){const fn=api[k];api[k]=(...args)=>serial(()=>fn(...args));}
 return Object.freeze(api);
}
