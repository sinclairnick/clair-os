import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Context } from 'hono';
import { shoppingItems, shoppingLists } from '../db/schema.ts';
import { eq } from 'drizzle-orm';
import {
	requireFamilyAccess,
	checkPolicy,
	getFamilyRole,
	loadResourceFacts,
	requireAuth,
	requireFamilyMember,
	requirePermission,
} from '../auth/index.ts';
import type { AppEnv } from '../types.ts';

export const shoppingRouter = new Hono<AppEnv>();

// Previously this router had no authentication at all: it trusted an
// `X-User-Id` request header for attribution and performed no ownership checks,
// so any caller could read, mutate, or delete any family's lists by id. Every
// route now runs through the session and the shared authorisation policy.
shoppingRouter.use('*', requireAuth);

/**
 * Item routes are addressed by item id, so authorise them against the list they
 * belong to.
 */
async function canEditList(c: Context<AppEnv>, listId: string): Promise<boolean> {
	const db = c.get('db');
	const user = c.get('user');

	const facts = await loadResourceFacts(db, 'shopping_list', listId);
	if (!facts) return false;

	const role = await getFamilyRole(db, user.id, facts.familyId);
	return checkPolicy('can_edit', 'shopping_list', facts, user.id, role);
}

// Get all shopping lists for a family
shoppingRouter.get('/lists', requireFamilyMember, async (c) => {
	const db = c.get('db');
	const familyId = c.get('familyId');

	const lists = await db.query.shoppingLists.findMany({
		where: eq(shoppingLists.familyId, familyId),
		with: {
			items: true,
		},
		orderBy: (lists, { desc }) => [desc(lists.createdAt)],
	});

	return c.json(lists);
});

// Create a new shopping list
const createListSchema = z.object({
	familyId: z.string().uuid(),
	name: z.string().min(1).max(100),
	pinned: z.boolean().optional().default(false),
});

shoppingRouter.post('/lists', zValidator('json', createListSchema), async (c) => {
	const db = c.get('db');
	const user = c.get('user');
	const data = c.req.valid('json');

	// Shopping lists are editable by any family member including children
	// (model.fga:28), so 'view' is the right bar for creating one too.
	const denied = await requireFamilyAccess(c, data.familyId, 'view');
	if (denied) return denied;

	const [list] = await db.insert(shoppingLists).values({
		...data,
		createdById: user.id,
	}).returning();

	return c.json(list, 201);
});

// Get a specific shopping list
shoppingRouter.get('/lists/:id',
	requirePermission('can_view', 'shopping_list', (c) => c.req.param('id')),
	async (c) => {
		const db = c.get('db');
		const listId = c.req.param('id');

		const list = await db.query.shoppingLists.findFirst({
			where: eq(shoppingLists.id, listId),
			with: {
				items: {
					orderBy: (items, { asc }) => [asc(items.sortOrder)],
				},
			},
		});

		if (!list) {
			return c.json({ error: 'Shopping list not found' }, 404);
		}

		return c.json(list);
	}
);

// Add item to shopping list
const addItemSchema = z.object({
	name: z.string().min(1).max(200),
	quantity: z.number().min(0).default(1),
	unit: z.string().optional().nullable(),
	category: z.string().optional().nullable(),
	sourceRecipeId: z.string().uuid().optional().nullable(),
	notes: z.string().optional().nullable(),
});

shoppingRouter.post('/lists/:id/items',
	requirePermission('can_edit', 'shopping_list', (c) => c.req.param('id')),
	zValidator('json', addItemSchema),
	async (c) => {
		const db = c.get('db');
		const listId = c.req.param('id');
		const user = c.get('user');
		const data = c.req.valid('json');

		// Find the minimum sort order to add to top
		const firstItem = await db.query.shoppingItems.findFirst({
			where: eq(shoppingItems.listId, listId),
			orderBy: (items, { asc }) => [asc(items.sortOrder)],
		});

		const sortOrder = firstItem ? firstItem.sortOrder - 1 : 0;

		const [item] = await db.insert(shoppingItems).values({
			listId,
			...data,
			sortOrder,
			addedById: user.id,
		}).returning();

		return c.json(item, 201);
	}
);

// Toggle item checked status
shoppingRouter.patch('/items/:id/toggle', async (c) => {
	const db = c.get('db');
	const itemId = c.req.param('id');

	const item = await db.query.shoppingItems.findFirst({
		where: eq(shoppingItems.id, itemId),
	});

	if (!item) {
		return c.json({ error: 'Item not found' }, 404);
	}

	if (!(await canEditList(c, item.listId))) {
		return c.json({ error: 'Forbidden' }, 403);
	}

	const [updatedItem] = await db.update(shoppingItems)
		.set({ checked: !item.checked })
		.where(eq(shoppingItems.id, itemId))
		.returning();

	return c.json(updatedItem);
});

// Rename an item
const updateItemNameSchema = z.object({
	name: z.string().min(1).max(200),
});

shoppingRouter.patch('/items/:id/name', zValidator('json', updateItemNameSchema), async (c) => {
	const db = c.get('db');
	const itemId = c.req.param('id');
	const data = c.req.valid('json');

	const existing = await db.query.shoppingItems.findFirst({
		where: eq(shoppingItems.id, itemId),
	});

	if (!existing) {
		return c.json({ error: 'Item not found' }, 404);
	}

	if (!(await canEditList(c, existing.listId))) {
		return c.json({ error: 'Forbidden' }, 403);
	}

	const [item] = await db.update(shoppingItems)
		.set({ name: data.name })
		.where(eq(shoppingItems.id, itemId))
		.returning();

	return c.json(item);
});

// Delete item
shoppingRouter.delete('/items/:id', async (c) => {
	const db = c.get('db');
	const itemId = c.req.param('id');

	const item = await db.query.shoppingItems.findFirst({
		where: eq(shoppingItems.id, itemId),
	});

	if (!item) {
		return c.json({ error: 'Item not found' }, 404);
	}

	if (!(await canEditList(c, item.listId))) {
		return c.json({ error: 'Forbidden' }, 403);
	}

	await db.delete(shoppingItems).where(eq(shoppingItems.id, itemId));

	return c.json({ success: true });
});

// Complete a shopping list
shoppingRouter.post('/lists/:id/complete',
	requirePermission('can_edit', 'shopping_list', (c) => c.req.param('id')),
	async (c) => {
		const db = c.get('db');
		const listId = c.req.param('id');

		const [list] = await db.update(shoppingLists)
			.set({ status: 'completed', completedAt: new Date() })
			.where(eq(shoppingLists.id, listId))
			.returning();

		return c.json(list);
	}
);

// Rename a shopping list
const updateListSchema = z.object({
	name: z.string().min(1).max(100).optional(),
	notes: z.string().optional().nullable(),
	pinned: z.boolean().optional(),
});

shoppingRouter.patch('/lists/:id',
	requirePermission('can_edit', 'shopping_list', (c) => c.req.param('id')),
	zValidator('json', updateListSchema),
	async (c) => {
		const db = c.get('db');
		const listId = c.req.param('id');
		const data = c.req.valid('json');

		const [list] = await db.update(shoppingLists)
			.set({
				...(data.name && { name: data.name }),
				...(data.notes !== undefined && { notes: data.notes }),
				...(data.pinned !== undefined && { pinned: data.pinned }),
			})
			.where(eq(shoppingLists.id, listId))
			.returning();

		if (!list) {
			return c.json({ error: 'Shopping list not found' }, 404);
		}

		return c.json(list);
	}
);

// Delete a shopping list
shoppingRouter.delete('/lists/:id',
	requirePermission('can_delete', 'shopping_list', (c) => c.req.param('id')),
	async (c) => {
		const db = c.get('db');
		const listId = c.req.param('id');

		// Items will be deleted via cascade
		await db.delete(shoppingLists).where(eq(shoppingLists.id, listId));

		return c.json({ success: true });
	}
);
