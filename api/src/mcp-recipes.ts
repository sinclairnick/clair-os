import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from './db/index.ts';
import { recipes } from './db/schema.ts';

const name = z.string().trim().min(1).max(200);
const minutes = z.number().int().min(0).max(100000).nullable();
const fields = z.strictObject({
	title: name,
	description: z.string().max(5000).nullable(),
	servings: z.number().int().positive().max(10000),
	yield: z.string().max(200).nullable(),
	prepTimeMinutes: minutes,
	cookTimeMinutes: minutes,
	tags: z.array(z.string().trim().min(1).max(80)).max(50),
	isSignature: z.boolean(),
	steps: z.array(z.string().trim().min(1).max(4000)).min(1).max(100)
		.describe('Plain text cooking steps. Replaces all instructions, including timers and rich formatting.'),
	ingredientGroups: z.array(z.strictObject({ id: name, name })).max(40)
		.describe('Ordered sections with unique local IDs. Supply with ingredients.'),
	ingredients: z.array(z.strictObject({
		name, quantity: z.number().nonnegative().max(1000000).default(1),
		unit: z.string().max(80).default(''),
		notes: z.string().max(1000).nullish(),
		category: z.string().max(100).nullish(),
		groupId: name.nullish(),
	})).max(200).describe('Complete ordered ingredient list. Include unchanged rows and their group IDs.'),
}).partial();

type Changes = z.infer<typeof fields>;
const recipeId = z.string().min(1).max(128);
const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function blocks(steps: string[]) {
	return JSON.stringify(steps.map((text, i) => ({
		id: crypto.randomUUID(), type: 'heading', props: { level: 3 },
		content: [{ type: 'text', text: 'Step ' + (i + 1), styles: {} }],
		children: [{
			id: crypto.randomUUID(), type: 'paragraph', props: {},
			content: [{ type: 'text', text, styles: {} }], children: [],
		}],
	})));
}

export class RecipeInputError extends Error {}

export function registerRecipeWrites(server: McpServer, db: Db, d1: D1Database, familyId: string,
	run: (op: () => Promise<unknown>) => Promise<{ content: { type: 'text'; text: string }[]; isError: boolean }>) {
	async function save(changes: Changes, sourceId?: string, version?: number) {
		const editing = version !== undefined;
		const source = sourceId ? await db.query.recipes.findFirst({
			where: and(eq(recipes.id, sourceId), eq(recipes.familyId, familyId)),
			with: {
				ingredientGroups: { orderBy: g => [asc(g.sortOrder)] },
				ingredients: { orderBy: i => [asc(i.sortOrder)] },
			},
		}) : undefined;
		if (sourceId && !source) return null;
		if (editing && source?.updatedAt.getTime() !== version)
			throw new RecipeInputError('Recipe changed. Read it again and reconfirm the edit.');
		if (changes.ingredientGroups && !changes.ingredients)
			throw new RecipeInputError('Include ingredients when replacing groups.');

		const id = editing ? source!.id : crypto.randomUUID();
		const updatedAt = new Date(Math.max(Date.now(), (version ?? 0) + 1));
		const { ingredients, ingredientGroups, steps, ...metadata } = changes;
		const values = {
			...metadata, updatedAt,
			...(steps && { instructions: blocks(steps) }),
		};
		const queries: D1PreparedStatement[] = [];
		function prepare(q: { toSQL(): { sql: string; params: unknown[] } }) {
			const { sql, params } = q.toSQL();
			return d1.prepare(sql).bind(...params);
		}
		if (!editing) {
			queries.push(prepare(db.insert(recipes).values({
				familyId, id, createdAt: updatedAt,
				description: source?.description, servings: source?.servings,
				yield: source?.yield, prepTimeMinutes: source?.prepTimeMinutes,
				cookTimeMinutes: source?.cookTimeMinutes, tags: source?.tags,
				instructions: source?.instructions, imageUrl: source?.imageUrl,
				isSignature: source?.isSignature, ...values, title: changes.title!,
			})));
		}

		// D1 batches are atomic. Guard every child write with the old version,
		// then advance the version last so a concurrent edit cannot lose rows.
		const guard = 'EXISTS (SELECT 1 FROM recipes WHERE id=?1 AND family_id=?2 AND updated_at=?3)';
		const scope = [id, familyId, version ?? updatedAt.getTime()];
		if (!editing || ingredients) {
			const groups = ingredientGroups ?? source?.ingredientGroups ?? [];
			const ids = new Map(groups.map(g => [g.id, crypto.randomUUID()]));
			if (ids.size !== groups.length) throw new RecipeInputError('Group IDs must be unique.');
			const rows = (ingredients ?? source?.ingredients ?? []).map(i => {
				if (i.groupId && !ids.has(i.groupId)) throw new RecipeInputError('Unknown ingredient group.');
				return { id: crypto.randomUUID(), name: i.name, quantity: i.quantity, unit: i.unit,
					notes: i.notes, category: i.category, groupId: i.groupId ? ids.get(i.groupId) : null };
			});
			if (editing) {
				for (const table of ['recipe_ingredients', 'ingredient_groups']) {
					queries.push(d1.prepare(`DELETE FROM ${table} WHERE recipe_id=?1 AND ${guard}`).bind(...scope));
				}
			}
			if (groups.length) queries.push(d1.prepare(`
				INSERT INTO ingredient_groups (id, recipe_id, name, sort_order)
				SELECT json_extract(value,'$.id'), ?1, json_extract(value,'$.name'), key
				FROM json_each(?4) WHERE ${guard}
			`).bind(...scope, JSON.stringify(groups.map(g => ({ id: ids.get(g.id), name: g.name })))));
			if (rows.length) queries.push(d1.prepare(`
				INSERT INTO recipe_ingredients (id, recipe_id, name, quantity, unit, notes, category, group_id, sort_order)
				SELECT json_extract(value,'$.id'), ?1, json_extract(value,'$.name'), json_extract(value,'$.quantity'),
					json_extract(value,'$.unit'), json_extract(value,'$.notes'), json_extract(value,'$.category'),
					json_extract(value,'$.groupId'), key FROM json_each(?4) WHERE ${guard}
			`).bind(...scope, JSON.stringify(rows)));
		}
		if (editing) queries.push(prepare(db.update(recipes).set(values).where(and(
			eq(recipes.id, id), eq(recipes.familyId, familyId), eq(recipes.updatedAt, new Date(version)),
		))));
		const results = await d1.batch(queries);
		if (editing && !results.at(-1)?.meta.changes)
			throw new RecipeInputError('Recipe changed. Read it again and reconfirm the edit.');
		return { id, title: changes.title ?? source?.title, version: updatedAt.getTime() };
	}

	server.registerTool('create_recipe', {
		description: 'Create a family recipe. Repeated calls create separate recipes.',
		annotations, inputSchema: fields.required({ title: true, steps: true, ingredients: true }),
	}, data => run(() => save(data)));
	server.registerTool('duplicate_recipe', {
		description: 'Create an independent copy with a new title and optional changes. Omitted fields are copied.',
		annotations, inputSchema: z.strictObject({ recipeId, changes: fields.required({ title: true }) }),
	}, data => run(() => save(data.changes, data.recipeId)));
	server.registerTool('update_recipe', {
		description: 'Read with get_recipe first. Show proposed changes and obtain explicit user confirmation before calling. Send only changed fields. Arrays replace all entries.',
		annotations: { ...annotations, destructiveHint: true },
		inputSchema: z.strictObject({
			recipeId, version: z.number().int().nonnegative().describe('Version from get_recipe'),
			confirmed: z.literal(true), changes: fields.refine(v => Object.keys(v).length > 0),
		}),
	}, data => run(() => save(data.changes, data.recipeId, data.version)));
}
