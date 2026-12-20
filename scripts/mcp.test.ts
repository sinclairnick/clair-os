import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, expect, test } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import app from '../api/src/index.ts';
import type { Env } from '../api/src/config.ts';

const write = 'clair_' + 'a'.repeat(43);
const read = 'clair_' + 'b'.repeat(43);
let env: Env;
let dispose: () => Promise<void>;

beforeAll(async () => {
	const proxy = await getPlatformProxy<Env>({ persist: false });
	dispose = proxy.dispose;
	env = {
		DB: proxy.env.DB, BETTER_AUTH_URL: 'https://example.test',
		MCP_ACCOUNTS: JSON.stringify([write, read].map((key, i) => ({
			name: 'test' + i, familyId: 'a', allowAdd: i === 0,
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
