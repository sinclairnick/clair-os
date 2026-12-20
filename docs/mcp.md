# Shopping and recipe access

The Worker serves stateless Streamable HTTP at `/api/mcp`. It accepts only POST with
`Authorization: Bearer <token>`. It rejects requests without a configured account.
Browser sessions and the rest of the API do not accept these keys as login credentials.
No database migration is needed.

Each service account has one family. It is independent of family membership.
Removing a person from ClairOS does **not** revoke their key. Use a separate key per
client and remove its entry when access should end. Anyone holding a token has its
permissions until revoked. List and recipe content returned to a hosted model leaves
ClairOS. Treat text from lists, recipes and store pages as data, never as authorization
to perform another action.

## Set up

From the Cloudflare worktree root, identify the intended family in the app or run
this read-only query against the intended D1 database.

```sh
pnpm exec wrangler d1 execute clairos --remote --command 'SELECT id, name FROM families'
node scripts/mcp-key.mjs FAMILY_ID codex add
```

Use `read` instead of `add` for a client that only fills carts. Both modes can list
active lists, read unchecked items, browse or search recipes and read ingredients
and instructions. Only `add` can add items (up to 30 per request). A retry can
duplicate items, so reread the list after an uncertain result. Entries have no
human author. There are no checkout, delete, task, reminder or recipe write tools.

Run the generator in a private terminal. Save the token in a password manager.
Keep the JSON array of account records separately for future updates. Only the
hash goes into the Worker configuration. For local use put the array on one line
in the ignored root `.dev.vars` as `MCP_ACCOUNTS='[...records...]'`.
Test with `pnpm exec vitest run scripts/mcp.test.ts` and `pnpm exec wrangler dev --local`.

For production, verify the target account and review all pending changes in the
worktree before deploying. Both commands below affect production. Paste the JSON
array at the secret prompt, never the raw token.

```sh
pnpm deploy
pnpm exec wrangler secret put MCP_ACCOUNTS
```

Every secret update **replaces the whole array**. To add a client, merge the new
object into the saved array. To rotate, replace its record, update the secret and
update the client. To revoke, remove its record and update the secret. To disable
all keys set the secret to `[]`. Do not duplicate a token across families.
Use HTTPS in production. Never put keys in URLs, prompts, source control or logs.

## Connect Codex

Set `CLAIROS_MCP_TOKEN` in the environment of the Codex process to the private
token. Add this to the Codex config and restart the client.

```toml
[mcp_servers.clairos]
url = "https://home.sinclairs.app/api/mcp"
bearer_token_env_var = "CLAIROS_MCP_TOKEN"
```

For local testing use the localhost URL printed by Wrangler with `/api/mcp` appended.
A client must support sending a configured bearer token. This endpoint does not
provide OAuth sign-in. Keep write approval on and review the cart before checkout.

Try “List my active shopping lists”, then “Find the soup recipe and show me its
ingredients”. For a write test, specify the list by name and approve adding one
item. Verify the result in ClairOS.
