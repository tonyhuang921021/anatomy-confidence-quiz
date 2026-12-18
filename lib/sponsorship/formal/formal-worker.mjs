import { randomUUID } from 'node:crypto';
/** No HTTP/scheduler exposure or network fallback. Caller supplies a verified
 * production reconciler; a single configured scheduler invokes this bounded job. */
export async function runFormalQueue({store,reconcile,limit=5,leaseToken=randomUUID()}){
 if(!store?.durable||store.environment!=='production'||store.schema!=='sponsorship_production_private'||typeof reconcile!=='function')throw Error('FORMAL_WORKER_DISABLED');
 await store.sweep({limit:100});const orders=await store.claim({leaseToken,limit});
 const summary={claimed:orders.length,finished:0,retryScheduled:0,leaseLost:0,reviewRequired:0};
 for(const order of orders){let outcome='unavailable';try{const result=await reconcile(order);outcome=result?.state??result?.outcome??'unavailable';}catch{/* Never persist error strings/provider response data. */}
  const allowed=['verified_paid','pending','failed','cancelled','refund_pending','partial_refund','refunded','unavailable','mismatch','multiple_transactions','no_transaction'];if(!allowed.includes(outcome))outcome='unavailable';
  const done=await store.finish({orderId:order.orderId,leaseToken,generation:order.generation,outcome,retryAfterSeconds:Math.min(3600,30*2**Math.min(7,Math.max(0,order.attempts-1)))});
  if(!done)summary.leaseLost++;else if(['pending','refund_pending','partial_refund','unavailable','no_transaction'].includes(outcome))summary.retryScheduled++;else summary.finished++;
  if(['mismatch','multiple_transactions'].includes(outcome))summary.reviewRequired++;
 }
 return summary;
}
