export function createSiteEntry(config:{
  env: Record<string,string|undefined>;
  reviewOnly:boolean;
}): (operation:'checkout'|'status'|'health'|'donors'|'donor-consent'|'webhook',request:Request)=>Promise<Response>;
