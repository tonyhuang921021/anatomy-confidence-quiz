// Server-only gate. Canary is restricted again after server-side identity verification.
export function sponsorshipRelease(env: NodeJS.ProcessEnv = process.env) {
  if (
    env.VERCEL_ENV !== "production" ||
    env.OEN_CHECKOUT_MODE !== "production" ||
    env.OEN_PRODUCTION_ENABLED !== "true" ||
    env.OEN_PULL_CLOUD_ENABLED !== "true"
  ) return "locked" as const;
  if (env.OEN_PUBLIC_CHECKOUT_ENABLED === "true") return "public" as const;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(env.OEN_RELEASE_CANARY_USER_ID ?? "")) return "canary" as const;
  return "locked" as const;
}
