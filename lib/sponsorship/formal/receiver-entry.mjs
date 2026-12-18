import {createCloudWebhook} from './cloud-webhook.mjs';
import {createFormalStore} from './formal-store.mjs';
import {paymentDatabaseOptions} from './payment-db-config.mjs';

const unavailable=()=>new Response(null,{status:503,headers:{'Cache-Control':'no-store'}});

/** Independent ingress. This module has no payment creation or worker transport. */
export function createReceiverEntry({env={},openClient}={}){
 return async request=>{
  if(env.OEN_WEBHOOK_RECEIVE_ONLY!=='true'||env.OEN_CLOUD_WEBHOOK_ENABLED!=='true')return unavailable();
  // Next can synthesize request.url with an internal origin behind TLS termination.
  // The direct Host must match the configured public origin. Never use Forwarded.
  let canonical;
  try{
   const current=new URL(request.url);
   const origin=new URL(env.OEN_WEBHOOK_ORIGIN);
   if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash
    ||current.pathname!=='/webhooks/oen'||current.search||current.hash
    ||(request.headers.has('host')?request.headers.get('host')!==origin.host:current.origin!==origin.origin))return new Response(null,{status:404});
   canonical=current.origin===origin.origin?request:new Request(new URL('/webhooks/oen',origin),request);
  }catch{return unavailable();}
  let session;
  const open=openClient??(async()=>{
   const {Client}=await import('pg');
   const client=new Client(paymentDatabaseOptions(env.OEN_WEBSITE_DATABASE_URL,'web',env.OEN_DATABASE_CA_PEM));
   client.on('error',()=>{});
   try{await client.connect();return client;}
   catch(error){await client.end().catch(()=>{});throw error;}
  });
  // Verify the signature before opening a dedicated database connection.
  const database={query:async (...args)=>(await (session??=open())).query(...args)};
  try{return await createCloudWebhook({env,store:createFormalStore(database),reviewOnly:false,allowReceiveOnly:true})(canonical);}
  catch{return unavailable();}
  finally{if(session)await session.then(client=>client.end(),()=>{}).catch(()=>{});}
 };
}
