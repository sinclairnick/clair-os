import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, expect, test } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import app from '../api/src/index.ts';
import type { Env } from '../api/src/config.ts';

const write = 'clair_' + 'a'.repeat(43);
const read = 'clair_' + 'b'.repeat(43);
const chef = 'clair_' + 'c'.repeat(43);
let env: Env;
let dispose: () => Promise<void>;

beforeAll(async () => {
	const proxy = await getPlatformProxy<Env>({ persist: false });
	dispose = proxy.dispose;
	env = {
		DB: proxy.env.DB, BETTER_AUTH_URL: 'https://example.test',
		MCP_ACCOUNTS: JSON.stringify([write, read, chef].map((key, i) => ({
			name: 'test' + i, familyId: 'a', allowAdd: i === 0, allowRecipeWrites: i === 2 || undefined,
			sha256: createHash('sha256').update(key).digest('hex'),
		}))),
	} as Env;
	const schema = readFileSync('api/src/db/migrations/0000_init.sql', 'utf8');
	const seed = [
		"INSERT INTO families VALUES ('a','A',0,0),('b','B',0,0)",
		"INSERT INTO shopping_lists(id,family_id,name,status,created_at) VALUES ('a','a','Home','active',0),('b','b','Other','active',0),('old','a','Old','completed',0)",
		"INSERT INTO shopping_items(id,list_id,name,checked) VALUES ('x','a','Done',1)",
		"INSERT INTO recipes(id,family_id,title,created_at,updated_at) VALUES ('a','a','Soup',0,0),('b','b','Hidden',0,0)",
		"INSERT INTO recipe_ingredients(id,recipe_id,name) VALUES ('i','a','Water')",
	];
	await env.DB.batch([...schema.split('--> statement-breakpoint'), ...seed]
		.filter(s => s.trim()).map(s => env.DB.prepare(s)));
}, 20000);
afterAll(async () => dispose?.());

function request(method: string, params = {}, token = write, origin?: string) {
	return app.request('/api/mcp', {
		method: 'POST', headers: {
			Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
			Authorization: 'Bearer ' + token, ...(origin ? { Origin: origin } : {}),
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	}, env);
}
async function rpc(method: string, params = {}, token = write) {
	const response = await request(method, params, token);
	expect(response.status).toBe(200);
	expect(response.headers.get('cache-control')).toBe('no-store');
	return response.json() as Promise<any>;
}
async function call(name: string, args = {}, token = write) {
	const { result, error } = await rpc('tools/call', { name, arguments: args }, token);
	if (error || result.isError) return null;
	return JSON.parse(result.content[0].text);
}

test('rejects invalid keys and untrusted browser origins', async () => {
	expect((await request('tools/list', {}, 'clair_' + 'z'.repeat(43))).status).toBe(401);
	expect((await request('tools/list', {}, write, 'https://other.test')).status).toBe(403);
});
test('initializes and advertises only granted tools', async () => {
	const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
	expect(init.result.serverInfo.name).toBe('clairos');
	const names = async (key: string) => (await rpc('tools/list', {}, key)).result.tools.map((t: any) => t.name).sort();
	const reads = ['get_recipe','get_shopping_list','get_shopping_lists','search_recipes'];
	expect(await names(read)).toEqual(reads);
	expect(await names(write)).toEqual(['add_shopping_items', ...reads]);
});
test('limits recipe reads and list discovery to one family', async () => {
	expect(await call('get_shopping_lists')).toEqual([{ id: 'a', name: 'Home', pinned: false }]);
	expect(await call('search_recipes', {}, read)).toMatchObject([{ title: 'Soup' }]);
	expect(await call('get_recipe', { recipeId: 'a' })).toMatchObject({ ingredients: [{ name: 'Water' }] });
	expect(await call('get_recipe', { recipeId: 'b' })).toBeNull();
	expect(await call('get_shopping_list', { listId: 'b' })).toBeNull();
});
test('blocks unauthorized, completed and invalid writes, then adds a batch', async () => {
	const add = (listId: string, token = write, items = [{ name: 'Milk' }]) =>
		call('add_shopping_items', { listId, items }, token);
	expect(await add('a', read)).toBeNull();
	expect(await add('b')).toBeNull();
	expect(await add('old')).toBeNull();
	expect(await add('a', write, [{ name: 'Rice' }, { name: ' ' }])).toBeNull();
	expect(await env.DB.prepare('SELECT count(*) AS n FROM shopping_items').first('n')).toBe(1);
	expect(await add('a', write, [{ name: 'Milk' }, { name: 'Rice' }])).toEqual({ added: 2 });
	expect(await call('get_shopping_list', { listId: 'a' }, read)).toMatchObject({
		items: [{ name: 'Milk', quantity: 1 }, { name: 'Rice' }],
	});
});

const recipe = {
	title: 'Bread', steps: ['Mix', 'Bake'], tags: ['baking'],
	ingredientGroups: [{ id: 'd', name: 'Dough' }],
	ingredients: [{ name: 'Flour', groupId: 'd', quantity: 1.5, unit: 'cups' }],
};
test('recipe grants are independent and family scoped', async () => {
	const { result } = await rpc('tools/list', {}, chef);
	expect(result.tools.map((t: any) => t.name).sort()).toEqual([
		'create_recipe', 'duplicate_recipe', 'get_recipe', 'get_shopping_list',
		'get_shopping_lists', 'search_recipes', 'update_recipe',
	]);
	for (const key of [read, write]) expect(await call('create_recipe', recipe, key)).toBeNull();
	expect(await call('create_recipe', { ...recipe, familyId: 'b' }, chef)).toBeNull();
	const changes = { title: 'Copy' };
	expect(await call('duplicate_recipe', { recipeId: 'b', changes }, chef)).toBeNull();
	expect(await call('update_recipe', { recipeId: 'b', changes, version: 0, confirmed: true }, chef)).toBeNull();
	expect(await env.DB.prepare("SELECT title FROM recipes WHERE id='b'").first('title')).toBe('Hidden');
});
test('creates, copies and edits grouped recipes with confirmation and stale edit protection', async () => {
	const created = await call('create_recipe', recipe, chef);
	expect(created).toMatchObject({ title: 'Bread' });
	const get = (recipeId: string) => call('get_recipe', { recipeId }, read);
	const original = await get(created.id);
	expect(JSON.parse(original.instructions)[0].children[0].content[0].text).toBe('Mix');
	expect(original.ingredients[0].groupId).toBe(original.ingredientGroups[0].id);
	const copy = await call('duplicate_recipe', { recipeId: created.id, changes: { title: 'Rolls' } }, chef);
	const clone = await get(copy.id);
	expect(clone).toMatchObject({ title: 'Rolls', tags: ['baking'], instructions: original.instructions });
	expect(clone.ingredientGroups[0].id).not.toBe(original.ingredientGroups[0].id);
	expect(clone.ingredients[0].groupId).toBe(clone.ingredientGroups[0].id);
	const patch = { recipeId: copy.id, version: clone.version, changes: { servings: 5 } };
	expect(await call('update_recipe', patch, chef)).toBeNull();
	const saved = await call('update_recipe', { ...patch, confirmed: true }, chef);
	expect(saved.version).toBeGreaterThan(clone.version);
	expect(await call('update_recipe', { ...patch, confirmed: true, changes: { ingredients: [] } }, chef)).toBeNull();
	const after = await get(copy.id);
	expect(after).toMatchObject({ servings: 5, instructions: original.instructions, ingredients: clone.ingredients });
	const edit = { recipeId: copy.id, version: after.version, confirmed: true };
	expect(await call('update_recipe', { ...edit, changes: { ingredients: [{ name: 'Salt', groupId: 'other' }] } }, chef)).toBeNull();
	expect(await get(copy.id)).toEqual(after);
	expect(await call('update_recipe', { ...edit, changes: {
		ingredients: [{ ...clone.ingredients[0], quantity: 2 }], steps: ['Stir'],
	} }, chef)).toBeTruthy();
	const edited = await get(copy.id);
	expect(edited.ingredients[0]).toMatchObject({ quantity: 2, groupId: edited.ingredientGroups[0].id });
	expect(JSON.parse(edited.instructions)[0].children[0].content[0].text).toBe('Stir');
	expect(await get(created.id)).toEqual(original);
});
