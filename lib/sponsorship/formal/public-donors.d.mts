export type PublicDonor={id:string;displayName:string;amount:number|null;currency:'TWD'};
export function parsePublicDonors(value:unknown):PublicDonor[]|null;
