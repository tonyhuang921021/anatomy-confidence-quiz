import { randomUUID } from 'node:crypto';
import { normalizeDonorPreferences } from '../donor-projection.mjs';
const S='sponsorship_production_private';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER=/^support_[A-Za-z0-9_-]{8,64}$/;
const CHECKOUT=/^[A-Za-z0-9]{27}$/;
const map=r=>({...r,ownerId:r.owner_id,orderId:r.order_id,idempotencyKey:r.idempotency_key,checkoutId:r.checkout_id,createdAt:new Date(r.created_at).getTime(),generation:Number(r.generation),attempts:r.attempts});
function owner(id){if(!UUID.test(id||''))throw Error('INVALID_OWNER');}
function orderId(id){if(!ORDER.test(id||''))throw Error('INVALID_ORDER');}
const OUTCOMES=new Set(['verified_paid','pending','failed','cancelled','refund_pending','partial_refund','refunded','unavailable','mismatch','multiple_transactions','no_transaction']);
/** Dedicated server connection, not a shared pool query method. Calls on one
 * instance serialize; row locks and constraints supply cross-connection safety.
 * Privileged instances must never be exposed to a client-controlled RPC dispatcher. */
export function createFormalStore(client,{captureTotals=false}={}){
 if(typeof window!=='undefined'||typeof client?.query!=='function')throw Error('SERVER_ONLY');
 let tail=Promise.resolve();
 const serial=work=>{const result=tail.then(work);tail=result.catch(()=>{});return result;};
 async function transaction(work){await client.query('BEGIN');try{const r=await work();await client.query('COMMIT');return r;}catch(e){await client.query('ROLLBACK');throw e;}}
 async function queue(id){await client.query(`insert into ${S}.reconciliation_queue(order_id) values($1) on conflict(order_id) do update set generation=${S}.reconciliation_queue.generation+1,due_at=now(),updated_at=now()`,[id]);}
 async function consumeRate(ownerId,operation,limit,seconds){
  const row=(await client.query(`insert into ${S}.rate_limits(owner_id,operation,window_started_at,attempts) values($1,$2,now(),1) on conflict(owner_id,operation) do update set attempts=case when ${S}.rate_limits.window_started_at<=now()-$4*interval '1 second' then 1 else least(${S}.rate_limits.attempts+1,$3+1) end,window_started_at=case when ${S}.rate_limits.window_started_at<=now()-$4*interval '1 second' then now() else ${S}.rate_limits.window_started_at end returning attempts`,[ownerId,operation,limit,seconds])).rows[0];return row.attempts<=limit;
 }
 const api={durable:true,environment:'production',schema:S,
 async rateLimit(ownerId,operation){owner(ownerId);const limits={checkout:5,reconcile:20,status:60,'donor-consent':10};if(!Object.hasOwn(limits,operation))throw Error('INVALID_OPERATION');return consumeRate(ownerId,operation,limits[operation],60);},
 async reserve(x){owner(x.ownerId);orderId(x.orderId);const rawPrefs=x.preferences??{};if(!rawPrefs||typeof rawPrefs!=='object'||Array.isArray(rawPrefs))throw Error('INVALID_DONOR_PREFERENCES');const prefs=normalizeDonorPreferences({...rawPrefs,displayName:rawPrefs.displayName??''});
  if(x.environment!=='production'||x.termsAccepted!==true||x.termsVersion!=='2026-11-12')throw Error('INVALID_TERMS');
  return transaction(async()=>{
   const inserted=await client.query(`insert into ${S}.orders(order_id,owner_id,request_key,idempotency_key,amount,terms_accepted,terms_version,request_preferences) values($1,$2,$3,$4,$5,$6,$7,$8::jsonb) on conflict do nothing returning *`,[x.orderId,x.ownerId,x.requestKey,x.idempotencyKey,x.amount,true,x.termsVersion,JSON.stringify(prefs)]);
   const row=inserted.rows[0]??(await client.query(`select * from ${S}.orders where owner_id=$1 and request_key=$2 for update`,[x.ownerId,x.requestKey])).rows[0];
   const original=row?.request_preferences;
   if(!row||row.amount!==x.amount||row.environment!==x.environment||row.terms_version!==x.termsVersion||['displayName','publishDisplayName','publishAmount'].some(k=>original?.[k]!==prefs[k]))throw Error('IDEMPOTENCY_CONFLICT');
   if(inserted.rows.length){if(!await consumeRate(x.ownerId,'reserve',20,3600))throw Error('RATE_LIMITED');await client.query(`insert into ${S}.donor_preferences(order_id,public_id,display_name,publish_display_name,publish_amount) values($1,$2,$3,$4,$5)`,[row.order_id,randomUUID(),prefs.displayName,prefs.publishDisplayName,prefs.publishAmount]);await queue(row.order_id);}
   return {created:inserted.rows.length===1,order:map(row)};
  });
 },
 async saveCheckout(id,x){orderId(id);if(!CHECKOUT.test(x.checkoutId||'')||!Number.isSafeInteger(x.checkoutExpiresAt))throw Error('INVALID_CHECKOUT');return transaction(async()=>{
  const r=await client.query(`update ${S}.orders set checkout_id=$2,checkout_expires_at=$3,state=case when state='reserved' then 'pending' else state end,updated_at=now() where order_id=$1 and (checkout_id is null or checkout_id=$2) returning *`,[id,x.checkoutId,x.checkoutExpiresAt]);if(r.rows.length!==1)throw Error('ORDER_CONFLICT');await queue(id);return map(r.rows[0]);
 });},
 async markUncertain(id){orderId(id);return transaction(async()=>{await client.query(`update ${S}.orders set state='uncertain',updated_at=now() where order_id=$1 and state in ('reserved','pending')`,[id]);await queue(id);});},
 async getOrder(ownerId,id){owner(ownerId);orderId(id);const row=(await client.query(`select * from ${S}.orders where owner_id=$1 and order_id=$2`,[ownerId,id])).rows[0];return row?map(row):null;},
 async applyVerifiedState(x){orderId(x.orderId);return transaction(async()=>{
  const row=(await client.query(`select * from ${S}.orders where order_id=$1 for update`,[x.orderId])).rows[0];
  if(!row||row.checkout_id!==x.checkoutId||row.amount!==x.expectedAmount)throw Error('ORDER_MISMATCH');
  const rank={reserved:0,pending:0,uncertain:0,failed:1,cancelled:1,verified_paid:2,refund_pending:3,partial_refund:4,refunded:5};
  if(!Object.hasOwn(rank,x.state)||!Number.isSafeInteger(x.refundAmount)||x.refundAmount<row.refund_amount||x.refundAmount>row.amount)throw Error('STATE_CONFLICT');
  if(rank[x.state]<rank[row.state])return; // late paid/failure results cannot undo a refund
  await client.query(`update ${S}.orders set state=$2,refund_amount=$3,last_verified_at=now(),verified_paid_at=case when $2='verified_paid' then coalesce(verified_paid_at,now()) else verified_paid_at end,updated_at=now() where order_id=$1`,[x.orderId,x.state,x.refundAmount]);
  if(captureTotals&&x.state==='verified_paid'&&Number.isSafeInteger(x.settledNetCents)&&x.settledNetCents>=0&&x.settledNetCents<=row.amount*100&&x.refundAmount===0){
   await client.query(`update ${S}.orders set settled_net_cents=$2, settlement_source='provider' where order_id=$1 and settlement_source is distinct from 'receipt'`,[x.orderId,x.settledNetCents]);
  }
 });},
 async markReview(id){orderId(id);await client.query(`update ${S}.orders set requires_review=true,updated_at=now() where order_id=$1`,[id]);},
 async queueHint(x){orderId(x.orderId);if(!CHECKOUT.test(x.checkoutId||''))throw Error('INVALID_CHECKOUT');return transaction(async()=>{
  // A signed notification may arrive before checkout save. Queue by already-reserved
  // order, but never learn a checkout id or financial state from webhook content.
  const row=(await client.query(`select checkout_id from ${S}.orders where order_id=$1 for update`,[x.orderId])).rows[0];
  if(row&&(row.checkout_id===null||row.checkout_id===x.checkoutId)){await queue(x.orderId);return true;}return false;
 });},
 async getConsent(ownerId,id){owner(ownerId);orderId(id);const row=(await client.query(`select p.* from ${S}.donor_preferences p join ${S}.orders o using(order_id) where o.owner_id=$1 and o.order_id=$2`,[ownerId,id])).rows[0];return row?{displayName:row.display_name,publishDisplayName:row.publish_display_name,publishAmount:row.publish_amount,revision:row.consent_revision}:null;},
 async withdrawConsent(x){owner(x.ownerId);orderId(x.orderId);if(typeof x.withdrawDisplayName!=='boolean'||typeof x.withdrawAmount!=='boolean'||!(x.withdrawDisplayName||x.withdrawAmount))throw Error('INVALID_REQUEST');return transaction(async()=>{
  const row=(await client.query(`select p.* from ${S}.donor_preferences p join ${S}.orders o using(order_id) where o.owner_id=$1 and o.order_id=$2 for update of p`,[x.ownerId,x.orderId])).rows[0];if(!row)throw Error('ORDER_NOT_FOUND');
  const changed=(x.withdrawDisplayName&&row.publish_display_name)||(x.withdrawAmount&&row.publish_amount);
  const r=(await client.query(`update ${S}.donor_preferences set display_name=case when $2 then null else display_name end,publish_display_name=publish_display_name and not $2,publish_amount=publish_amount and not $3,consent_revision=consent_revision+$4,consent_updated_at=case when $4=1 then now() else consent_updated_at end where order_id=$1 returning *`,[x.orderId,x.withdrawDisplayName,x.withdrawAmount,changed?1:0])).rows[0];
  return {displayName:r.display_name,publishDisplayName:r.publish_display_name,publishAmount:r.publish_amount,revision:r.consent_revision};
 });},
 async listPublicDonors(){const rows=(await client.query(`select p.public_id,case when p.publish_display_name then p.display_name else '匿名贊助者' end as display_name,case when p.publish_amount then o.amount else null end as amount from ${S}.orders o join ${S}.donor_preferences p using(order_id) where o.environment='production' and o.state='verified_paid' and o.refund_amount=0 and not o.requires_review and o.verified_paid_at is not null and o.last_verified_at>=o.verified_paid_at and (p.publish_display_name or p.publish_amount) order by o.verified_paid_at desc,o.order_id limit 100`)).rows;return rows.map(r=>({id:r.public_id,displayName:r.display_name,amount:r.amount,currency:'TWD'}));},
 async publicTotals(){const row=(await client.query(`select * from ${S}.public_sponsorship_totals()`)).rows[0];if(!row||row.gross_cents===null)return null;const grossCents=Number(row.gross_cents),netCents=Number(row.net_cents);if(!Number.isSafeInteger(grossCents)||grossCents<0||!Number.isSafeInteger(netCents)||netCents<0||netCents>grossCents||typeof row.net_complete!=='boolean')throw Error('INVALID_TOTALS');return {grossCents,netCents,netComplete:row.net_complete,currency:'TWD'};},
 async sweep({limit=100}={}){if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Error('INVALID_LIMIT');const r=await client.query(`insert into ${S}.reconciliation_queue(order_id) select o.order_id from ${S}.orders o where not o.requires_review and o.state not in ('refunded','failed','cancelled') and (o.last_verified_at is null or o.last_verified_at < now()-case when o.state='verified_paid' then interval '1 hour' else interval '1 minute' end) and not exists(select 1 from ${S}.reconciliation_queue q where q.order_id=o.order_id) order by o.created_at limit $1 on conflict do nothing returning order_id`,[limit]);return r.rows.length;},
 async claim({leaseToken,limit=5}){if(!UUID.test(leaseToken||'')||!Number.isSafeInteger(limit)||limit<1||limit>10)throw Error('INVALID_CLAIM');return transaction(async()=>{
  const rows=(await client.query(`with due as(select q.order_id from ${S}.reconciliation_queue q join ${S}.orders o using(order_id) where q.due_at<=now() and (q.lease_expires_at is null or q.lease_expires_at<=now()) and not o.requires_review order by q.due_at,q.order_id for update of q skip locked limit $1), leased as(update ${S}.reconciliation_queue q set lease_token=$2,lease_expires_at=now()+interval '5 minutes',attempts=attempts+1,updated_at=now() from due where q.order_id=due.order_id returning q.*) select o.*,l.generation,l.attempts from leased l join ${S}.orders o using(order_id)`,[limit,leaseToken])).rows;return rows.map(map);
 });},
 async finish({orderId:id,leaseToken,generation,outcome,retryAfterSeconds=30}){orderId(id);if(!UUID.test(leaseToken||'')||!Number.isSafeInteger(generation)||generation<1||!OUTCOMES.has(outcome)||!Number.isSafeInteger(retryAfterSeconds)||retryAfterSeconds<1||retryAfterSeconds>3600)throw Error('INVALID_FINISH');return transaction(async()=>{
  // Keep global lock order consistent with saveCheckout/queueHint: order first, queue second.
  const lockedOrder=await client.query(`select order_id from ${S}.orders where order_id=$1 for update`,[id]);
  if(lockedOrder.rows.length!==1)return false;
  const row=(await client.query(`select *,lease_expires_at>now() as lease_valid from ${S}.reconciliation_queue where order_id=$1 for update`,[id])).rows[0];
  if(!row||row.lease_token!==leaseToken||!row.lease_valid)return false;
  if(Number(row.generation)!==generation){await client.query(`update ${S}.reconciliation_queue set lease_token=null,lease_expires_at=null,due_at=now(),updated_at=now() where order_id=$1`,[id]);return false;}
  if(['mismatch','multiple_transactions'].includes(outcome)){await client.query(`update ${S}.orders set requires_review=true where order_id=$1`,[id]);}
  if(['verified_paid','refunded','failed','cancelled','mismatch','multiple_transactions'].includes(outcome))await client.query(`delete from ${S}.reconciliation_queue where order_id=$1`,[id]);
  else await client.query(`update ${S}.reconciliation_queue set lease_token=null,lease_expires_at=null,due_at=now()+$2*interval '1 second',last_outcome=$3,updated_at=now() where order_id=$1`,[id,retryAfterSeconds,outcome]);
  return true;
 });}
 };
 // Serialize use of this dedicated connection, including non-transaction reads.
 for(const key of Object.keys(api))if(typeof api[key]==='function'){const fn=api[key];api[key]=(...args)=>serial(()=>fn(...args));}
 return Object.freeze(api);
}
