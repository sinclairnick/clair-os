import { createHash, randomBytes } from 'node:crypto';

const [familyId, name, mode, ...extra] = process.argv.slice(2);
if (!familyId?.trim() || !name?.trim() || !['read', 'add', 'recipes', 'both'].includes(mode) || extra.length) {
	console.error('Usage: node scripts/mcp-key.mjs <family-id> <account-name> read|add|recipes|both');
	process.exit(1);
}

const token = 'clair_' + randomBytes(32).toString('base64url');
const account = {
	name, familyId, allowAdd: mode === 'add' || mode === 'both',
	allowRecipeWrites: mode === 'recipes' || mode === 'both',
	sha256: createHash('sha256').update(token).digest('hex'),
};
console.log('Private client token (save securely now):', token);
console.log('Worker MCP_ACCOUNTS value for this account alone:');
console.log(JSON.stringify([account]));
