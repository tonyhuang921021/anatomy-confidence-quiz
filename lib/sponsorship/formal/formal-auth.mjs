import {createClient} from '@supabase/supabase-js';
const URL='https://ejyniduhsyurxocabqqp.supabase.co';
/** Uses server-verified getUser, never decoded JWT/user_metadata authorization. */
export function createFormalAuthenticator({publishableKey,fetchImpl=globalThis.fetch,clientFactory=createClient}){
 if(typeof window!=='undefined'||typeof publishableKey!=='string'||!publishableKey||typeof fetchImpl!=='function')throw Error('AUTH_NOT_CONFIGURED');
 const client=clientFactory(URL,publishableKey,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},global:{fetch:(input,init={})=>{
  const url=new globalThis.URL(typeof input==='string'||input instanceof globalThis.URL?input:input.url);if(url.origin!==URL||url.pathname!=='/auth/v1/user'||url.search||url.hash)throw Error('AUTH_DESTINATION_DENIED');
  return fetchImpl(input,{...init,method:'GET',redirect:'error',signal:AbortSignal.timeout(4000)});
 }}});
 return async token=>{try{if(typeof token!=='string'||token.length>16384)return null;const {data,error}=await client.auth.getUser(token);if(error||!data?.user||data.user.is_anonymous)return null;return {id:data.user.id,isAnonymous:false};}catch{return null;}};
}
