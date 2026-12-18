/** Outbound-only worker. No listener, daemon, credentials, or default network transport. */
const ORDER=/^support_[A-Za-z0-9_-]{8,64}$/;
const CHECKOUT=/^[A-Za-z0-9]{27}$/;
export function readPullWorkerConfiguration(env={}) {
 if(env.OEN_CHECKOUT_MODE!=='production'||env.OEN_PRODUCTION_ENABLED!=='true'||env.OEN_IMAC_WORKER_ENABLED!=='true')return {enabled:false};
 if(env.OEN_PRODUCTION_EGRESS_APPROVED!=='true'||!env.OEN_PRODUCTION_TOKEN)throw Error('WORKER_NOT_CONFIGURED');
 const ip=env.OEN_APPROVED_EGRESS_IPV4;
 if(typeof ip!=='string'||!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)||ip.split('.').some(n=>Number(n)>255))throw Error('INVALID_APPROVED_IP');
 const origin=new URL(env.OEN_PRODUCTION_ORIGIN);if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw Error('INVALID_ORIGIN');
 return {enabled:true,environment:'production',apiOrigin:'https://payment-api.oen.tw',checkoutOrigin:'https://sinjmed.oen.tw',origin:origin.origin,token:env.OEN_PRODUCTION_TOKEN,approvedIp:ip};
}
export async function runPullCheckoutOnce({configuration:c,store,workerId,leaseToken,fetchImpl,getEgressIPv4,reviewOnly=true,now=Date.now,privatePilot=false}) {
 if(reviewOnly||!c?.enabled)throw Error('FORMAL_DISABLED');
 if(c.environment!=='production'||c.apiOrigin!=='https://payment-api.oen.tw'||!c.token||typeof fetchImpl!=='function'||typeof getEgressIPv4!=='function')throw Error('WORKER_NOT_CONFIGURED');
 // Checking an observed IP does NOT establish ISP permanence. Approval must be separate.
 let observed;try{observed=await getEgressIPv4();}catch{await store.heartbeat({workerId,ready:false});return {state:'offline'};}
 if(observed!==c.approvedIp){await store.heartbeat({workerId,ready:false});return {state:'egress_mismatch'};}
 await store.heartbeat({workerId,ready:true});await store.sweepCheckout();
 const job=await store.claimCheckout({workerId,leaseToken,leaseSeconds:30});if(!job)return {state:'idle'};
 if(!ORDER.test(job.orderId)||!Number.isSafeInteger(job.amount)||job.amount<100||job.amount>2147483647||job.currency!=='TWD'||!/^support_[A-Za-z0-9_-]{8,100}$/.test(job.idempotencyKey))throw Error('INVALID_JOB');
 if(!await store.markCheckoutStarted({orderId:job.orderId,leaseToken:job.leaseToken}))return {state:'lease_lost'};
 const startedAt=now();
 const successUrl=privatePilot?c.origin+'/sponsorship?pilot=returned':c.origin+'/payment-return?order='+encodeURIComponent(job.orderId);
 const failureUrl=privatePilot?c.origin+'/sponsorship?pilot=incomplete':c.origin+'/payment-failure/'+encodeURIComponent(job.orderId);
 try {
  const response=await fetchImpl(c.apiOrigin+'/checkout',{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000),headers:{Authorization:`Bearer ${c.token}`,'Content-Type':'application/json',Accept:'application/json','Idempotency-Key':job.idempotencyKey},body:JSON.stringify({merchantId:'sinjmed',currency:'TWD',amount:job.amount,orderId:job.orderId,successUrl,failureUrl,productDetails:[{productionCode:privatePilot?'private-payment-pilot':'website-support',description:privatePilot?'網站贊助私人測試':'網站維護贊助',quantity:1,unit:'次',unitPrice:job.amount}]})});
  if(!response.ok||response.redirected||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('INVALID_RESPONSE');
  const reader=response.body?.getReader();if(!reader)throw Error('INVALID_RESPONSE');let size=0,chunks=[];
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536)throw Error('INVALID_RESPONSE');chunks.push(value);}}finally{await reader.cancel();}
  const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(body.code!=='S0000'||!CHECKOUT.test(body.data?.id))throw Error('INVALID_RESPONSE');
  const saved=await store.completeCheckout({orderId:job.orderId,leaseToken:job.leaseToken,checkoutId:body.data.id,checkoutExpiresAt:startedAt+300000});
  if(!saved)throw Error('LEASE_LOST');return {state:'completed',orderId:job.orderId};
 }catch{
  // Never re-POST after crossing the dispatch fence, even if response was lost.
  await store.markCheckoutUncertain({orderId:job.orderId,leaseToken:job.leaseToken});return {state:'uncertain',orderId:job.orderId};
 }
}
