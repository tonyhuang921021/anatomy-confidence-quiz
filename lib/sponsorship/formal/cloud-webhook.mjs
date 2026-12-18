import {verifyOenSignature} from './formal-security.mjs';
const ORDER=/^support_[A-Za-z0-9_-]{8,64}$/, ID=/^[A-Za-z0-9]{27}$/;
const reply=status=>new Response(null,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
/** Independent ingress: deliberately never reads API tokens or egress configuration. */
export function readCloudWebhookConfiguration(env={},allowReceiveOnly=false) {
 const receiveOnly=allowReceiveOnly&&env.OEN_WEBHOOK_RECEIVE_ONLY==='true';
 if(env.OEN_CLOUD_WEBHOOK_ENABLED!=='true'||(!receiveOnly&&(env.OEN_CHECKOUT_MODE!=='production'||env.OEN_PRODUCTION_ENABLED!=='true')))return {enabled:false};
 let url;try{url=new URL(receiveOnly?env.OEN_WEBHOOK_ORIGIN:env.OEN_PRODUCTION_ORIGIN);}catch{throw Error('INVALID_WEBHOOK_ORIGIN');}
 if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.hostname.endsWith('.testing.oen.tw'))throw Error('INVALID_WEBHOOK_ORIGIN');
 if(typeof env.OEN_PAYMENT_WEBHOOK_SECRET!=='string'||!env.OEN_PAYMENT_WEBHOOK_SECRET.startsWith('pay_whsec_')||env.OEN_PAYMENT_WEBHOOK_SECRET.length<=10)throw Error('INVALID_SIGNING_SECRET');
 return {enabled:true,origin:url.origin,webhookSecret:env.OEN_PAYMENT_WEBHOOK_SECRET};
}
/** No listener, no default database, no financial-state mutation. Returns 200 only
 * after a durable hint commits. Timeout may race a commit: retry is safe.
 * Deployment must also enforce ingress request/connection rate limits and DB
 * statement/lock timeouts; a JS deadline cannot cancel a PostgreSQL transaction.
 */
export function createCloudWebhook({env,store,reviewOnly=true,allowReceiveOnly=false,deadlineMs=3000,nowSeconds=()=>Math.floor(Date.now()/1000)}={}) {
 if(reviewOnly)return async()=>reply(503);
 const c=readCloudWebhookConfiguration(env,allowReceiveOnly);
 if(!c.enabled)return async()=>reply(503);
 if(!store?.durable||store.environment!=='production'||typeof store.queueHint!=='function')throw Error('DURABLE_STORE_REQUIRED');
 if(!Number.isInteger(deadlineMs)||deadlineMs<1||deadlineMs>3000||typeof nowSeconds!=='function')throw Error('INVALID_DEADLINE');
 return async request=>{
  const u=new URL(request.url);
  if(u.origin!==c.origin||u.pathname!=='/webhooks/oen'||u.search||u.hash||u.username||u.password)return reply(404);
  if(request.method!=='POST')return reply(405);
  // OEN is a server-to-server sender; reject browser cross-origin submissions.
  const origin=request.headers.get('origin'),site=request.headers.get('sec-fetch-site');
  if((origin&&origin!==c.origin)||(site&&site!=='none'))return reply(403);
  if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||'')||request.headers.get('content-encoding'))return reply(415);
  const len=request.headers.get('content-length');if(len!==null&&(!/^\d+$/.test(len)||Number(len)>65536))return reply(413);
  const reader=request.body?.getReader();if(!reader)return reply(400);
  let timer,expired=false;
  const work=async()=>{
   const chunks=[];let size=0;
   while(true){const {done,value}=await reader.read();if(expired)return 503;if(done)break;size+=value.byteLength;if(size>65536)return 413;chunks.push(value);}
   const raw=Buffer.concat(chunks);
   if(!verifyOenSignature(raw,request.headers.get('OenPay-Signature'),c.webhookSecret,nowSeconds()))return 401;
   let event;try{event=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{return 400;}
   if(!event||typeof event!=='object'||Array.isArray(event)||!['charge','refund'].includes(event.purpose)||event.merchantId!=='sinjmed'||typeof event.orderId!=='string'||!ORDER.test(event.orderId))return 400;
   const id=event.transactionId??event.id;
   if(typeof id!=='string'||!ID.test(id)||(event.transactionId!==undefined&&event.id!==undefined&&event.transactionId!==event.id))return 400;
   if(expired)return 503;
   return await store.queueHint({checkoutId:id,orderId:event.orderId})===true?200:503;
  };
  try{return reply(await Promise.race([work(),new Promise(resolve=>{timer=setTimeout(()=>{expired=true;resolve(503);},deadlineMs);})]));}
  catch{return reply(503);}
  finally{clearTimeout(timer);void reader.cancel().catch(()=>{});}
 };
}
