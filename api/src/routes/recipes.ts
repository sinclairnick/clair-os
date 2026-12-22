import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { recipes, recipeIngredients, ingredientGroups, userFavoriteRecipes } from '../db/schema.ts';
import { eq, and, or, gte, lte, like, sql, asc, desc, count, getTableColumns } from 'drizzle-orm';
import {
	requireFamilyAccess,
	requireAuth,
	requireFamilyMember,
	requirePermission,
} from '../auth/index.ts';
import type { AppEnv } from '../types.ts';

export const recipesRouter = new Hono<AppEnv>();

// Apply auth to all routes
recipesRouter.use('*', requireAuth);

// Shared ingredient schema
const ingredientSchema = z.object({
	id: z.string().optional(),
	name: z.string().min(1),
	quantity: z.number().default(1),
	unit: z.string().default(''),
	notes: z.string().optional(),
	category: z.string().optional(),
	groupId: z.string().nullable().optional(),
});

// Ingredient group schema
const ingredientGroupSchema = z.object({
	id: z.string().optional(),
	name: z.string().min(1),
	sortOrder: z.number().optional(),
});

// Get all recipes for a family with search, sort, and filters
recipesRouter.get('/', requireFamilyMember, async (c) => {
	const db = c.get('db');
	const user = c.get('user');
	const familyId = c.get('familyId');
	const {
		sort,
		order,
		search,
		minServings,
		maxServings,
		yield: yieldFilter,
		minTime,
		maxTime,
		minIngredients,
		maxIngredients
	} = c.req.query();

	// Subquery for ingredient count
	const sq = db.select({
		recipeId: recipeIngredients.recipeId,
		count: count(recipeIngredients.id).as('count')
	})
		.from(recipeIngredients)
		.groupBy(recipeIngredients.recipeId)
		.as('sq');

	// Select all columns except instructions to reduce payload size
	const { instructions, ...safeRecipeColumns } = getTableColumns(recipes);

	const query = db.select({
		...safeRecipeColumns,
		ingredientCount: sql<number>`coalesce(${sq.count!}, 0)`.mapWith(Number),
		favorite: sql<boolean>`CASE WHEN ${userFavoriteRecipes.recipeId} IS NOT NULL THEN true ELSE false END`.as('favorite')
	})
		.from(recipes)
		.leftJoin(sq, eq(recipes.id, sq.recipeId))
		.leftJoin(userFavoriteRecipes, and(
			eq(recipes.id, userFavoriteRecipes.recipeId),
			eq(userFavoriteRecipes.userId, user.id)
		))
		.$dynamic();

	// Filters
	const filters = [eq(recipes.familyId, familyId)];

	if (search) {
		// SQLite's LIKE is already case-insensitive for ASCII, which is what the
		// Postgres ilike() calls here were relying on.
		const searchFilter = or(
			like(recipes.title, `%${search}%`),
			like(recipes.description, `%${search}%`)
		);
		if (searchFilter) {
			filters.push(searchFilter);
		}
	}

	if (minServings) filters.push(gte(recipes.servings, Number(minServings)));
	if (maxServings) filters.push(lte(recipes.servings, Number(maxServings)));

	if (yieldFilter) {
		filters.push(like(recipes.yield, `%${yieldFilter}%`));
	}

	if (minTime) {
		// Total time = prep + cook (treat null as 0)
		const totalTime = sql`coalesce(${recipes.prepTimeMinutes}, 0) + coalesce(${recipes.cookTimeMinutes}, 0)`;
		filters.push(gte(totalTime, Number(minTime)));
	}
	if (maxTime) {
		const totalTime = sql`coalesce(${recipes.prepTimeMinutes}, 0) + coalesce(${recipes.cookTimeMinutes}, 0)`;
		filters.push(lte(totalTime, Number(maxTime)));
	}

	if (minIngredients) {
		filters.push(gte(sql`coalesce(${sq.count}, 0)`, Number(minIngredients)));
	}
	if (maxIngredients) {
		filters.push(lte(sql`coalesce(${sq.count}, 0)`, Number(maxIngredients)));
	}

	query.where(and(...filters));

	// Sorting
	const sortDir = order === 'asc' ? asc : desc;

	if (sort === 'ingredientCount') {
		query.orderBy(sortDir(sql`coalesce(${sq.count}, 0)`));
	} else if (sort === 'totalTime') {
		query.orderBy(sortDir(sql`coalesce(${recipes.prepTimeMinutes}, 0) + coalesce(${recipes.cookTimeMinutes}, 0)`));
	} else {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		let sortField: any = recipes.createdAt;
		switch (sort) {
			case 'title': sortField = recipes.title; break;
			case 'createdAt': sortField = recipes.createdAt; break;
			case 'updatedAt': sortField = recipes.updatedAt; break;
			case 'prepTime': sortField = recipes.prepTimeMinutes; break;
			case 'cookTime': sortField = recipes.cookTimeMinutes; break;
			case 'servings': sortField = recipes.servings; break;
		}
		query.orderBy(sortDir(sortField));
	}

	const results = await query;
	return c.json(results);
});

// Create a new recipe
const createRecipeSchema = z.object({
	familyId: z.string().uuid(),
	title: z.string().min(1).max(200),
	description: z.string().optional(),
	servings: z.number().int().min(1).default(4),
	yield: z.string().optional(),
	prepTimeMinutes: z.number().int().min(0).optional(),
	cookTimeMinutes: z.number().int().min(0).optional(),
	instructions: z.string().default(''),
	imageUrl: z.string().url().optional(),
	isSignature: z.boolean().default(false),
	tags: z.array(z.string()).default([]),
	ingredientGroups: z.array(ingredientGroupSchema).default([]),
	ingredients: z.array(ingredientSchema).default([]),
});

recipesRouter.post('/', zValidator('json', createRecipeSchema), async (c) => {
	const db = c.get('db');
	const user = c.get('user');
	const data = c.req.valid('json');

	// Creation used to be unchecked — any authenticated user could create a
	// recipe inside any family by passing its id.
	const denied = await requireFamilyAccess(c, data.familyId);
	if (denied) return denied;

	const { ingredients, ingredientGroups: groups, ...recipeData } = data;

	// Create recipe
	const [recipe] = await db.insert(recipes).values({
		...recipeData,
		createdById: user.id,
	}).returning();

	// Create ingredient groups and build ID mapping.
	//
	// IDs are generated here rather than read back from RETURNING: SQLite gives
	// no guarantee that a multi-row INSERT ... RETURNING yields rows in the
	// order they were supplied, so pairing returned rows with input by index
	// would silently mis-link ingredients to their groups.
	const groupIdMap = new Map<string, string>();

	if (groups.length > 0) {
		const groupRows = groups.map((group, i) => ({
			id: crypto.randomUUID(),
			recipeId: recipe.id,
			name: group.name,
			sortOrder: group.sortOrder ?? i,
		}));

		await db.insert(ingredientGroups).values(groupRows);

		groups.forEach((originalGroup, i) => {
			if (originalGroup.id) {
				groupIdMap.set(originalGroup.id, groupRows[i].id);
			}
		});
	}

	// Create ingredients with group references
	if (ingredients.length > 0) {
		await db.insert(recipeIngredients).values(
			ingredients.map((ing, index) => ({
				recipeId: recipe.id,
				name: ing.name,
				quantity: ing.quantity,
				unit: ing.unit,
				notes: ing.notes,
				category: ing.category,
				groupId: ing.groupId ? (groupIdMap.get(ing.groupId) ?? null) : null,
				sortOrder: index,
			}))
		);
	}

	// Fetch complete recipe with ingredients and groups
	const completeRecipe = await db.query.recipes.findFirst({
		where: eq(recipes.id, recipe.id),
		with: {
			ingredientGroups: {
				orderBy: (groups, { asc }) => [asc(groups.sortOrder)],
			},
			ingredients: {
				orderBy: (ingredients, { asc }) => [asc(ingredients.sortOrder)],
			},
		},
	});

	return c.json(completeRecipe, 201);
});

// Get a specific recipe
recipesRouter.get('/:id',
	requirePermission('can_view', 'recipe', (c) => c.req.param('id')),
	async (c) => {
		const db = c.get('db');
		const user = c.get('user');
		const recipeId = c.req.param('id');

		const recipe = await db.query.recipes.findFirst({
			where: eq(recipes.id, recipeId),
			with: {
				ingredientGroups: {
					orderBy: (groups, { asc }) => [asc(groups.sortOrder)],
				},
				ingredients: {
					orderBy: (ingredients, { asc }) => [asc(ingredients.sortOrder)],
				},
				createdBy: true,
				favoritedBy: {
					where: eq(userFavoriteRecipes.userId, user.id),
					limit: 1,
				},
			},
		});

		if (!recipe) {
			return c.json({ error: 'Recipe not found' }, 404);
		}

		return c.json({
			...recipe,
			favorite: recipe.favoritedBy.length > 0,
			favoritedBy: undefined,
		});
	}
);

// Update a recipe
const updateRecipeSchema = z.object({
	title: z.string().min(1).max(200).optional(),
	description: z.string().optional(),
	servings: z.number().int().min(1).optional(),
	yield: z.string().optional(),
	prepTimeMinutes: z.number().int().min(0).optional(),
	cookTimeMinutes: z.number().int().min(0).optional(),
	instructions: z.string().optional(),
	imageUrl: z.string().url().optional(),
	isSignature: z.boolean().optional(),
	tags: z.array(z.string()).optional(),
	ingredientGroups: z.array(ingredientGroupSchema).optional(),
	ingredients: z.array(ingredientSchema).optional(),
});

recipesRouter.patch('/:id',
	requirePermission('can_edit', 'recipe', (c) => c.req.param('id')),
	zValidator('json', updateRecipeSchema),
	async (c) => {
		const db = c.get('db');
		const recipeId = c.req.param('id');
		const data = c.req.valid('json');

		const { ingredients, ingredientGroups: groups, ...recipeData } = data;

		// Update recipe metadata
		// Ingredient-only saves must also invalidate outstanding MCP edits.
		if (ingredients || groups || Object.keys(recipeData).length > 0) {
			await db.update(recipes)
				.set({ ...recipeData, updatedAt: new Date() })
				.where(eq(recipes.id, recipeId));
		}

		// Build group ID mapping for new groups
		const groupIdMap = new Map<string, string>();

		// Update ingredient groups if provided
		if (groups) {
			const existingGroups = await db.query.ingredientGroups.findMany({
				where: eq(ingredientGroups.recipeId, recipeId),
			});

			const existingGroupIds = new Set(existingGroups.map(g => g.id));
			const incomingGroupIds = new Set(groups.map(g => g.id).filter(id => id && typeof id === 'string'));

			// Delete groups that are not in the new list
			const groupsToDelete = [...existingGroupIds].filter(id => !incomingGroupIds.has(id));
			if (groupsToDelete.length > 0) {
				await Promise.all(
					groupsToDelete.map(id =>
						db.delete(ingredientGroups).where(eq(ingredientGroups.id, id))
					)
				);
			}

			// Upsert groups
			for (let i = 0; i < groups.length; i++) {
				const group = groups[i];
				const groupId = group.id;
				if (groupId && existingGroupIds.has(groupId)) {
					// Update existing
					await db.update(ingredientGroups)
						.set({ name: group.name, sortOrder: group.sortOrder ?? i })
						.where(eq(ingredientGroups.id, groupId));
					groupIdMap.set(groupId, groupId);
				} else {
					// Insert new, with a client-generated id so the mapping does not
					// depend on RETURNING order (see the create handler above).
					const newGroupId = crypto.randomUUID();
					await db.insert(ingredientGroups).values({
						id: newGroupId,
						recipeId,
						name: group.name,
						sortOrder: group.sortOrder ?? i,
					});
					if (groupId) {
						groupIdMap.set(groupId, newGroupId);
					}
				}
			}
		}

		// Update ingredients if provided
		if (ingredients) {
			const existingIngredients = await db.query.recipeIngredients.findMany({
				where: eq(recipeIngredients.recipeId, recipeId),
			});

			const existingIds = new Set(existingIngredients.map(i => i.id));
			const incomingIds = new Set(ingredients.map(i => i.id).filter(id => id && typeof id === 'string'));

			// Delete ingredients that are not in the new list
			const idsToDelete = [...existingIds].filter(id => !incomingIds.has(id));
			if (idsToDelete.length > 0) {
				await Promise.all(
					idsToDelete.map(id =>
						db.delete(recipeIngredients).where(eq(recipeIngredients.id, id))
					)
				);
			}

			// Upsert ingredients
			await Promise.all(
				ingredients.map((ing, index) => {
					const ingId = ing.id;
					const resolvedGroupId = ing.groupId
						? (groupIdMap.get(ing.groupId) ?? null)
						: null;

					if (ingId && existingIds.has(ingId)) {
						// Update existing
						return db.update(recipeIngredients)
							.set({
								name: ing.name,
								quantity: ing.quantity,
								unit: ing.unit,
								notes: ing.notes,
								category: ing.category,
								groupId: resolvedGroupId,
								sortOrder: index,
							})
							.where(eq(recipeIngredients.id, ingId));
					} else {
						// Insert new
						return db.insert(recipeIngredients).values({
							recipeId,
							name: ing.name,
							quantity: ing.quantity,
							unit: ing.unit,
							notes: ing.notes,
							category: ing.category,
							groupId: resolvedGroupId,
							sortOrder: index,
						});
					}
				})
			);
		}

		const updatedRecipe = await db.query.recipes.findFirst({
			where: eq(recipes.id, recipeId),
			with: {
				ingredientGroups: {
					orderBy: (groups, { asc }) => [asc(groups.sortOrder)],
				},
				ingredients: {
					orderBy: (ingredients, { asc }) => [asc(ingredients.sortOrder)],
				},
			},
		});

		return c.json(updatedRecipe);
	}
);

// Delete a recipe
recipesRouter.delete('/:id',
	requirePermission('can_delete', 'recipe', (c) => c.req.param('id')),
	async (c) => {
		const db = c.get('db');
		const recipeId = c.req.param('id');

		await db.delete(recipes).where(eq(recipes.id, recipeId));

		return c.json({ success: true });
	}
);

// Toggle user favorite
recipesRouter.post('/:id/favorite',
	requirePermission('can_view', 'recipe', (c) => c.req.param('id')),
	async (c) => {
		const db = c.get('db');
		const user = c.get('user');
		const recipeId = c.req.param('id');
		const { favorite } = await c.req.json<{ favorite: boolean }>();

		if (favorite) {
			await db.insert(userFavoriteRecipes)
				.values({
					userId: user.id,
					recipeId,
				})
				.onConflictDoNothing();
		} else {
			await db.delete(userFavoriteRecipes)
				.where(and(
					eq(userFavoriteRecipes.userId, user.id),
					eq(userFavoriteRecipes.recipeId, recipeId)
				));
		}

		return c.json({ success: true });
	}
);
