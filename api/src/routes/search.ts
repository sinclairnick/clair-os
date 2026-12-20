import { Hono } from 'hono';
import { recipes, shoppingLists, tasks, reminders, bills } from '../db/schema.ts';
import { eq, and, like, or } from 'drizzle-orm';
import { requireAuth, requireFamilyMember } from '../auth/index.ts';
import type { AppEnv } from '../types.ts';

export const searchRouter = new Hono<AppEnv>();

searchRouter.use('*', requireAuth);
searchRouter.use('*', requireFamilyMember);

searchRouter.get('/', async (c) => {
	const db = c.get('db');
	const familyId = c.get('familyId');
	const query = c.req.query('q');

	if (!query || query.length < 2) {
		return c.json({
			recipes: [],
			shoppingLists: [],
			tasks: [],
			reminders: [],
			bills: [],
		});
	}

	// SQLite's LIKE is case-insensitive for ASCII, matching what ilike() did here.
	const searchPattern = `%${query}%`;

	// Every candidate below is already constrained to the caller's family, and
	// `can_view` on all of these types is simply family membership — which
	// requireFamilyMember has established. That is why there is no longer a
	// per-row authorisation pass here.
	const [
		recipeCandidates,
		shoppingListCandidates,
		taskCandidates,
		reminderCandidates,
		billCandidates,
	] = await Promise.all([
		db.query.recipes.findMany({
			where: and(
				eq(recipes.familyId, familyId),
				or(like(recipes.title, searchPattern), like(recipes.description, searchPattern))
			),
			limit: 10,
		}),
		db.query.shoppingLists.findMany({
			where: and(
				eq(shoppingLists.familyId, familyId),
				like(shoppingLists.name, searchPattern)
			),
			limit: 10,
			with: {
				items: {
					columns: { id: true },
				}
			}
		}),
		db.query.tasks.findMany({
			where: and(
				eq(tasks.familyId, familyId),
				or(like(tasks.title, searchPattern), like(tasks.description, searchPattern))
			),
			limit: 10,
		}),
		db.query.reminders.findMany({
			where: and(
				eq(reminders.familyId, familyId),
				or(like(reminders.title, searchPattern), like(reminders.description, searchPattern))
			),
			limit: 10,
		}),
		db.query.bills.findMany({
			where: and(
				eq(bills.familyId, familyId),
				or(like(bills.name, searchPattern), like(bills.description, searchPattern))
			),
			limit: 10,
		}),
	]);

	return c.json({
		recipes: recipeCandidates,
		shoppingLists: shoppingListCandidates.map(s => ({
			...s,
			itemCount: s.items.length
		})),
		tasks: taskCandidates,
		reminders: reminderCandidates,
		bills: billCandidates,
	});
});
