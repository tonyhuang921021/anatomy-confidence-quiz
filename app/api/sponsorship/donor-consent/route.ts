import {serveOen} from "@/lib/sponsorship/oen-site-entry";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=30;
export function POST(request:Request) { return serveOen("donor-consent",request); }
