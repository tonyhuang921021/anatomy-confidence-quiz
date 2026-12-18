import {createSiteEntry} from "@/lib/sponsorship/formal/site-entry.mjs";
import {sponsorshipRelease} from "@/lib/sponsorship/public-release";
const entry = createSiteEntry({env:process.env,reviewOnly:false});
export async function serveOen(operation: "checkout"|"status"|"health"|"donors"|"donor-consent",request:Request) {
  const release=sponsorshipRelease();
  if (release==="locked" || (release!=="public"&&operation==="donors")) return new Response(null,{status:503,headers:{"Cache-Control":"no-store"}});
  return entry(operation,request);
}
