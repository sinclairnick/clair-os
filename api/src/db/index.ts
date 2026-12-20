import { drizzle } from 'drizzle-orm/d1';
import * as schema from './schema.ts';
import type { Env } from '../config.ts';

/**
 * D1 bindings are per-request, so there is no module-scope `db` singleton.
 * The root middleware in index.ts builds one per request and puts it on the
 * Hono context; handlers read it with `c.get('db')`.
 */
export function createDb(env: Env) {
	return drizzle(env.DB, { schema });
}

export type Db = ReturnType<typeof createDb>;
