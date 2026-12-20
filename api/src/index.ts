import { Hono } from 'hono';
import { mcp } from './mcp.ts';
import { logger } from 'hono/logger';
import { createAuth } from './auth.ts';
import { createDb } from './db/index.ts';
import { recipesRouter } from './routes/recipes.ts';
import { shoppingRouter } from './routes/shopping.ts';
import { tasksRouter } from './routes/tasks.ts';
import { familiesRouter } from './routes/families.ts';
import { pushRouter } from './routes/push.ts';
import { storageRouter } from './routes/storage.ts';
import { remindersRouter } from './routes/reminders.ts';
import { billsRouter } from './routes/bills.ts';
import { dashboardRouter } from './routes/dashboard.ts';
import { searchRouter } from './routes/search.ts';
import type { AppEnv } from './types.ts';

const app = new Hono<AppEnv>();

// MCP authenticates service keys independently of browser sessions.
app.route('/api/mcp', mcp);
app.use('*', logger());

// D1/R2 bindings only exist per-request, so the database handle and the
// better-auth instance are built here and read by handlers via c.get(...).
// No CORS middleware: the Worker serves the SPA and the API on one origin.
app.use('*', async (c, next) => {
	const db = createDb(c.env);
	c.set('db', db);
	c.set('auth', createAuth(c.env, db));
	await next();
});

// Health check
app.get('/', (c) => {
	return c.json({ status: 'ok', name: 'ClairOS API', version: '0.4.0' });
});

app.get('/api/health', async (c) => {
	try {
		await c.env.DB.prepare('SELECT 1').first();
		return c.json({
			status: 'healthy',
			database: 'connected',
			timestamp: new Date().toISOString()
		});
	} catch (error) {
		console.error('Health check failed:', error);
		return c.json({
			status: 'unhealthy',
			database: 'disconnected',
			error: error instanceof Error ? error.message : String(error),
			timestamp: new Date().toISOString()
		}, 503);
	}
});

// BetterAuth routes - handles all /api/auth/* paths
app.on(['GET', 'POST'], '/api/auth/*', (c) => {
	return c.get('auth').handler(c.req.raw);
});

// API routes
app.route('/api/families', familiesRouter);
app.route('/api/recipes', recipesRouter);
app.route('/api/shopping', shoppingRouter);
app.route('/api/tasks', tasksRouter);
app.route('/api/storage', storageRouter);
app.route('/api/push', pushRouter);
app.route('/api/reminders', remindersRouter);
app.route('/api/bills', billsRouter);
app.route('/api/dashboard', dashboardRouter);
app.route('/api/search', searchRouter);

export default app;

export type { Variables } from './types.ts';
