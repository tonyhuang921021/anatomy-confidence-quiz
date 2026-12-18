import {createReceiverEntry} from "@/lib/sponsorship/formal/receiver-entry.mjs";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export const POST=createReceiverEntry({env:process.env});
