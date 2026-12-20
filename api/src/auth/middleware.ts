import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import {
	checkPolicy,
	getFamilyRole,
	loadResourceFacts,
	type Permission,
	type ResourceType,
} from './policy.ts';
import type { AppEnv, AuthUser, FamilyRole } from '../types.ts';

export type { AuthUser } from '../types.ts';

export interface AuthContext {
	user: AuthUser;
}

/**
 * Per-request cache of resolved family roles, so a request that checks several
 * permissions against the same family only hits the database once.
 */
const roleCache = new WeakMap<object, Map<string, FamilyRole | null>>();

async function resolveRole(c: Context<AppEnv>, userId: string, familyId: string) {
	let cache = roleCache.get(c.req.raw);
	if (!cache) {
		cache = new Map();
		roleCache.set(c.req.raw, cache);
	}

	const key = `${userId}:${familyId}`;
	if (cache.has(key)) return cache.get(key)!;

	const role = await getFamilyRole(c.get('db'), userId, familyId);
	cache.set(key, role);
	return role;
}

// Middleware to require authentication
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
	const session = await c.get('auth').api.getSession({
		headers: c.req.raw.headers,
	});

	if (!session?.user) {
		return c.json({ error: 'Unauthorized' }, 401);
	}

	c.set('user', {
		id: session.user.id,
		email: session.user.email,
		name: session.user.name,
	});

	await next();
});

// Factory function for permission checking middleware
export function requirePermission(
	permission: Permission,
	resourceType: ResourceType,
	getResourceId: (c: Context<AppEnv>) => string | null
) {
	return createMiddleware<AppEnv>(async (c, next) => {
		const user = c.get('user') as AuthUser | undefined;

		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const resourceId = getResourceId(c);
		if (!resourceId) {
			return c.json({ error: 'Resource ID required' }, 400);
		}

		const facts = await loadResourceFacts(c.get('db'), resourceType, resourceId);
		if (!facts) {
			return c.json({ error: 'Not found' }, 404);
		}

		const role = await resolveRole(c, user.id, facts.familyId);

		if (!checkPolicy(permission, resourceType, facts, user.id, role)) {
			// Don't distinguish "not yours" from "doesn't exist" for non-members.
			return c.json({ error: role === null ? 'Not found' : 'Forbidden' }, role === null ? 404 : 403);
		}

		// Downstream handlers can rely on these being populated.
		c.set('familyId', facts.familyId);
		c.set('familyRole', role!);

		await next();
	});
}

/**
 * Resolve the family for a request from `?familyId=` or `:familyId`, and assert
 * the caller holds at least `minimum` rights over it.
 */
function familyGate(minimum: 'view' | 'edit' | 'admin', forbiddenMessage: string) {
	return createMiddleware<AppEnv>(async (c, next) => {
		const user = c.get('user') as AuthUser | undefined;

		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const familyId = c.req.query('familyId') || c.req.param('familyId');

		if (!familyId) {
			return c.json({ error: 'familyId is required' }, 400);
		}

		const role = await resolveRole(c, user.id, familyId);

		const allowed =
			minimum === 'view'
				? role !== null
				: minimum === 'edit'
					? role === 'admin' || role === 'member'
					: role === 'admin';

		if (!allowed) {
			return c.json({ error: forbiddenMessage }, 403);
		}

		c.set('familyId', familyId);
		c.set('familyRole', role!);

		await next();
	});
}

// Middleware to check family membership
export const requireFamilyMember = familyGate('view', 'Not a member of this family');

// Middleware to require write rights on the family (excludes the `child` role)
export const requireFamilyEditor = familyGate('edit', 'Write access required');

// Middleware to require family admin role
export const requireFamilyAdmin = familyGate('admin', 'Admin access required');

/**
 * Assert access to a family named in a request *body* (rather than the query
 * string or path), for create endpoints.
 *
 * Previously these endpoints checked nothing at all: any authenticated user
 * could create a recipe/task/reminder/bill inside any family by passing its id,
 * because `setupResourcePermissions` only ever wrote FGA tuples and never
 * verified membership first.
 *
 * Returns an error Response when access is denied, or null when it is allowed,
 * so callers read as `const denied = await ...; if (denied) return denied;`.
 * Denials distinguish "not in this family" from "in it, but read-only".
 */
export async function requireFamilyAccess(
	c: Context<AppEnv>,
	familyId: string,
	minimum: 'view' | 'edit' = 'edit'
): Promise<Response | null> {
	const user = c.get('user');
	const role = await resolveRole(c, user.id, familyId);

	if (role === null) {
		return c.json({ error: 'Not a member of this family' }, 403);
	}

	if (minimum === 'edit' && role === 'child') {
		return c.json({ error: 'Write access required' }, 403);
	}

	c.set('familyId', familyId);
	c.set('familyRole', role);
	return null;
}
