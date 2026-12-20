import type { Env } from './config.ts';
import type { Db } from './db/index.ts';
import type { Auth } from './auth.ts';

export interface AuthUser {
	id: string;
	email: string;
	name: string;
}

export type FamilyRole = 'admin' | 'member' | 'child';

export type Variables = {
	db: Db;
	auth: Auth;
	user: AuthUser;
	familyId: string;
	familyRole: FamilyRole;
};

/** The Hono generic used by every router in this app. */
export type AppEnv = { Bindings: Env; Variables: Variables };
