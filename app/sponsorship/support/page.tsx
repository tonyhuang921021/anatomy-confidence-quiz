import type {Metadata} from "next";
import {SponsorshipSupportForm} from "@/components/SponsorshipSupportForm";
import {SponsorshipPullForm} from "@/components/SponsorshipPullForm";
import {sponsorshipRelease} from "@/lib/sponsorship/public-release";
import "../sponsorship.css";
import "../donor-preview.css";
export const dynamic="force-dynamic";
export const metadata:Metadata={title:"贊助方式｜一階醫師國考刷題測驗",robots:{index:false,follow:false},referrer:"no-referrer"};
export default function Page(){return sponsorshipRelease()==="public"?<SponsorshipPullForm/>:<SponsorshipSupportForm/>;}
