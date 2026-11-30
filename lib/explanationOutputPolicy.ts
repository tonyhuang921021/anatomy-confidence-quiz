// Provider model limit, not an editorial word-count target. Standard usage includes reasoning.
// Sources: https://developers.openai.com/api/docs/models/gpt-6.1-terra
// https://developers.openai.com/api/docs/guides/reasoning
export const MODEL_OUTPUT_TOKENS = 128000;
export const LEGACY_OUTPUT_TOKENS = 2400;
export const MAX_EXPLANATION_TEXT_CHARS = 16 * 1024 * 1024;
export const MAX_EXPLANATION_FRAME_CHARS = 32 * 1024 * 1024;
export type ExplanationOutputPolicy = {revision:string;model:string;pricingRevision:string;maxInputTokens:number;maxOutputTokens:number;inputRate:number;outputRate:number;serviceTier:string};
export const HEALTHCARE_EXPLANATION_MODEL = 'gpt-6.2-sol-healthcare';
export const HEALTHCARE_PRICING_REVISION = '2026-11-24-sol-healthcare-standard';
export function matchesExplanationServedModel(requested: string, served: string | null, policy: ExplanationOutputPolicy | null | undefined) {
 // The Responses API reports the underlying base model for Healthcare. Only
 // accept this exact observed pair, bound to the signed Healthcare policy.
 if(requested!==HEALTHCARE_EXPLANATION_MODEL)return requested===served;
 return (served===requested || served==='gpt-6.2-sol') &&
  !!validatedOutputPolicy(policy,requested,HEALTHCARE_PRICING_REVISION,2000000,10000000);
}
export function validatedOutputPolicy(value: unknown, model: string, pricing: string, inputRate: number, outputRate: number): ExplanationOutputPolicy | null {
 const p=value as ExplanationOutputPolicy;
 if (!p || p.model!==model || p.pricingRevision!==pricing || p.inputRate!==inputRate || p.outputRate!==outputRate ||
     p.maxInputTokens!==16000 || p.maxOutputTokens!==MODEL_OUTPUT_TOKENS || p.serviceTier!=='default') return null;
 const terra=p.revision==='terra-model-max-v1' && model==='gpt-6.1-terra' && pricing==='2026-11-02-terra-standard' && inputRate===1000000 && outputRate===5000000;
 const healthcare=p.revision==='sol-healthcare-model-max-v1' && model===HEALTHCARE_EXPLANATION_MODEL && pricing===HEALTHCARE_PRICING_REVISION && inputRate===2000000 && outputRate===10000000;
 return terra || healthcare ? p : null;
}
export function outputUsageCost(policy:ExplanationOutputPolicy, inputTokens:number,outputTokens:number) {
 if(!Number.isSafeInteger(inputTokens)||inputTokens<0||inputTokens>policy.maxInputTokens||!Number.isSafeInteger(outputTokens)||outputTokens<0||outputTokens>policy.maxOutputTokens)return null;
 const sum=inputTokens*policy.inputRate+outputTokens*policy.outputRate;
 return Number.isSafeInteger(sum)?Math.ceil(sum/1000000):null;
}
