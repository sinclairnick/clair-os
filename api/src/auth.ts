import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import * as schema from './db/schema.ts';
import { parseConfig, type Env } from './config.ts';
import type { Db } from './db/index.ts';

/**
 * Built per-request, since the secrets it needs only exist on `env`.
 *
 * Password hashes and sessions carry over unchanged from the Postgres
 * deployment — better-auth's scrypt hashes are storage-format-identical, so
 * migrated users stay logged in and keep their existing passwords.
 */
export function createAuth(env: Env, db: Db) {
	const config = parseConfig(env);

	return betterAuth({
		database: drizzleAdapter(db, {
			provider: 'sqlite',
			schema: {
				user: schema.users,
				session: schema.sessions,
				account: schema.accounts,
				verification: schema.verifications,
			},
		}),
		secret: config.BETTER_AUTH_SECRET,
		baseURL: config.BETTER_AUTH_URL,
		emailAndPassword: {
			enabled: true,
			minPasswordLength: 8,
		},
		session: {
			expiresIn: 60 * 60 * 24 * 7, // 7 days
			updateAge: 60 * 60 * 24, // 1 day
			cookieCache: {
				enabled: true,
				maxAge: 60 * 5, // 5 minutes
			},
		},
		// EXTRA_TRUSTED_ORIGIN exists so the Worker can be smoke-tested on its
		// *.workers.dev URL before DNS is cut over to it — without it, sign-in
		// from that origin is rejected as cross-site. Unset it after cutover.
		trustedOrigins: [
			config.BETTER_AUTH_URL,
			'http://localhost:5173',
			'http://localhost:8787',
			...(config.EXTRA_TRUSTED_ORIGIN ? [config.EXTRA_TRUSTED_ORIGIN] : []),
		],
		// Social providers
		socialProviders: {
			google: {
				clientId: config.GOOGLE_OAUTH_CLIENT_ID,
				clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
				redirectURI: config.BETTER_AUTH_URL + '/api/auth/callback/google',
			},
		},
	});
}

export type Auth = ReturnType<typeof createAuth>;
