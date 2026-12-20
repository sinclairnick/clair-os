import { z } from "zod"

/**
 * Cloudflare bindings and environment.
 *
 * `DB` and `BUCKET` come from wrangler.jsonc bindings; the string values are a
 * mix of `vars` (BETTER_AUTH_URL, R2_PUBLIC_URL) and secrets set with
 * `wrangler secret put`.
 */
export interface Env {
	MCP_ACCOUNTS?: string
	DB: D1Database
	BUCKET: R2Bucket
	BETTER_AUTH_SECRET: string
	BETTER_AUTH_URL: string
	GOOGLE_OAUTH_CLIENT_ID: string
	GOOGLE_OAUTH_CLIENT_SECRET: string
	R2_PUBLIC_URL: string
	VAPID_PUBLIC_KEY: string
	EXTRA_TRUSTED_ORIGIN?: string
}

const configSchema = z.object({
	BETTER_AUTH_SECRET: z.string(),
	BETTER_AUTH_URL: z.string(),
	GOOGLE_OAUTH_CLIENT_ID: z.string(),
	GOOGLE_OAUTH_CLIENT_SECRET: z.string(),
	R2_PUBLIC_URL: z.string(),
	// Optional: only used to hand the key to the service worker. Nothing sends
	// notifications right now, so a missing value must not fail every request —
	// this config is parsed on the request path.
	VAPID_PUBLIC_KEY: z.string().default(""),
	// Optional extra allowed origin, for testing the deployed Worker on its
	// *.workers.dev URL before DNS points at it.
	EXTRA_TRUSTED_ORIGIN: z.string().default(""),
})

export type Config = z.infer<typeof configSchema>

/**
 * Bindings only exist per-request in Workers, so config is parsed from `env`
 * rather than read eagerly at module scope.
 */
export function parseConfig(env: Env): Config {
	return configSchema.parse({
		BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
		BETTER_AUTH_URL: env.BETTER_AUTH_URL,
		GOOGLE_OAUTH_CLIENT_ID: env.GOOGLE_OAUTH_CLIENT_ID,
		GOOGLE_OAUTH_CLIENT_SECRET: env.GOOGLE_OAUTH_CLIENT_SECRET,
		R2_PUBLIC_URL: env.R2_PUBLIC_URL,
		VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
		EXTRA_TRUSTED_ORIGIN: env.EXTRA_TRUSTED_ORIGIN,
	})
}
