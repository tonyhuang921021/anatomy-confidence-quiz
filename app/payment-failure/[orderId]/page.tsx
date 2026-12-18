import type {Metadata} from "next";
import {SponsorshipPaymentUnavailable} from "@/components/SponsorshipPaymentUnavailable";
import {SponsorshipPullReturn} from "@/components/SponsorshipPullReturn";
import {sponsorshipRelease} from "@/lib/sponsorship/public-release";
import "../../sponsorship/sponsorship.css";
export const dynamic="force-dynamic";
export const metadata:Metadata={title:"付款結果｜贊助與支出",referrer:"no-referrer",robots:{index:false,follow:false}};
export default function Page({params}:{params:{orderId:string}}) {
 const order=params.orderId;
 if(sponsorshipRelease()==="locked"||typeof order!=="string")return <SponsorshipPaymentUnavailable/>;
 return <main id="main-content" className="shell sponsorship-page support-page"><SponsorshipPullReturn orderId={order} returned failed/></main>;
}
