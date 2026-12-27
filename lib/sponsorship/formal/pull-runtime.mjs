import {randomUUID} from 'node:crypto';
import {createPullStore} from './pull-store.mjs';
import {createFormalStore} from './formal-store.mjs';
import {handlePullRequest} from './pull-handler.mjs';
import {handleFormalRequest} from './formal-handler.mjs';
import {createCloudWebhook,readCloudWebhookConfiguration} from './cloud-webhook.mjs';
import {readPullWorkerConfiguration,runPullCheckoutOnce} from './pull-worker.mjs';
import {runFormalQueue} from './formal-worker.mjs';
import {verifyFormalOrder} from './formal-service.mjs';
/** Caller supplies separate dedicated TLS DB connections; no listener starts.
 * Cloud holds webhook secret but never reads an OEN API token. Native worker holds
 * OEN API token, not webhook secret. Platform auth/DB role provisioning is separate.
 */
export function createPullCloud({env={},checkoutClient,eventClient,authenticate,reviewOnly=true}){
 if(reviewOnly||env.OEN_CHECKOUT_MODE!=='production'||env.OEN_PRODUCTION_ENABLED!=='true'||env.OEN_PULL_CLOUD_ENABLED!=='true')return {handle:async()=>new Response(null,{status:503}),webhook:async()=>new Response(null,{status:503})};
 if(!readCloudWebhookConfiguration(env).enabled)throw Error('WEBHOOK_NOT_CONFIGURED');
 const u=new URL(env.OEN_PRODUCTION_ORIGIN);if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('INVALID_ORIGIN');
 if(checkoutClient===eventClient)throw Error('DEDICATED_CONNECTIONS_REQUIRED');
 const store=createPullStore(checkoutClient),events=createFormalStore(eventClient);
 return {handle:(operation,request)=>{const common={configuration:{enabled:true,origin:u.origin},authenticate,rateLimit:(id,op)=>events.rateLimit(id,op),reviewOnly:false};return operation==='donor-consent'?handleFormalRequest(operation,request,{...common,store:events}):handlePullRequest(operation,request,{...common,store});},webhook:createCloudWebhook({env,store:events,reviewOnly:false}),publicDonors:()=>events.listPublicDonors(),publicTotals:()=>events.publicTotals()};
}
export function createPullMac({env={},checkoutClient,reconcileClient,workerId,fetchImpl,getEgressIPv4,reviewOnly=true}){
 if(reviewOnly)return {tick:async()=>{throw Error('FORMAL_DISABLED');},stop:async()=>{}};
 const configuration=readPullWorkerConfiguration(env);if(!configuration.enabled)throw Error('FORMAL_DISABLED');
 if(checkoutClient===reconcileClient)throw Error('DEDICATED_CONNECTIONS_REQUIRED');
 const store=createPullStore(checkoutClient),reconciliation=createFormalStore(reconcileClient,{captureTotals:env.OEN_TOTALS_FEE_CAPTURE_ENABLED==='true'});let active=false;
 return {async tick(){
  if(active)throw Error('WORKER_BUSY');active=true;
  try{const checkout=await runPullCheckoutOnce({configuration,store,workerId,leaseToken:randomUUID(),fetchImpl,getEgressIPv4,reviewOnly:false});
   if(['offline','egress_mismatch'].includes(checkout.state))return {checkout};
   // Re-check outbound identity before the separate reconciliation batch.
   if(await getEgressIPv4()!==configuration.approvedIp){await store.heartbeat({workerId,ready:false});return {checkout,reconciliation:'egress_mismatch'};}
   const reconciled=await runFormalQueue({store:reconciliation,reconcile:order=>verifyFormalOrder({configuration,store:reconciliation,order},fetchImpl)});return {checkout,reconciled};
  }catch(e){try{await store.heartbeat({workerId,ready:false});}catch{}throw e;}finally{active=false;}
 },stop:()=>store.heartbeat({workerId,ready:false})};
}
