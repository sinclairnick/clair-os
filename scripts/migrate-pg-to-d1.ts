/**
 * Export production Postgres into D1-ready SQL.
 *
 * READ-ONLY against Postgres: this script issues SELECT statements and nothing
 * else. It never writes, alters, or deletes anything in the source database.
 *
 *   TZ=UTC DATABASE_URL=postgres://... pnpm migrate:export
 *
 * Then apply the result:
 *
 *   wrangler d1 execute clairos --remote --file=./migration-out/data.sql
 *
 * Re-runnable: statements are INSERT OR REPLACE, so a partial failure can
 * simply be run again.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { TABLES } from './pg-to-d1/columns.ts';
import {
	NEW_IMAGE_PREFIX,
	OLD_IMAGE_PREFIX,
	buildInsert,
	checkTimezone,
	rewriteImageUrl,
} from './pg-to-d1/convert.ts';

const OUT_DIR = process.env.OUT_DIR ?? 'migration-out';

async function main() {
	checkTimezone();

	const connectionString = process.env.DATABASE_URL;
	if (!connectionString) {
		throw new Error('DATABASE_URL is required');
	}

	const sql = postgres(connectionString, {
		max: 1,
		// Keep numerics exact rather than letting the driver round them.
		types: {},
	});

	const statements: string[] = [
		'-- ClairOS Postgres → D1 data migration',
		`-- generated ${new Date().toISOString()}`,
		'PRAGMA defer_foreign_keys = true;',
		'',
	];

	const counts: Record<string, number> = {};
	let imagesRewritten = 0;
	const unexpectedImageUrls: string[] = [];

	try {
		for (const spec of TABLES) {
			const columnList = Object.keys(spec.columns)
				.map((c) => `"${c}"`)
				.join(', ');

			const rows = await sql.unsafe<Record<string, unknown>[]>(
				`SELECT ${columnList} FROM "${spec.table}"`
			);

			counts[spec.table] = rows.length;
			console.error(`${spec.table.padEnd(24)} ${String(rows.length).padStart(6)} rows`);

			if (rows.length === 0) continue;

			// Repoint recipe images at R2. Done here rather than as a post-import
			// UPDATE so the data that lands in D1 is already correct.
			if (spec.table === 'recipes') {
				for (const row of rows) {
					const url = row.image_url;
					if (typeof url !== 'string' || url === '') continue;

					const rewritten = rewriteImageUrl(url);
					if (rewritten === null) {
						unexpectedImageUrls.push(`${String(row.id)}  ${url}`);
					} else {
						row.image_url = rewritten;
						imagesRewritten++;
					}
				}
			}

			statements.push(`-- ${spec.table} (${rows.length} rows)`);
			for (const row of rows) {
				statements.push(buildInsert(spec.table, spec.columns, row));
			}
			statements.push('');
		}

		// Sanity assertion: an admin-less family would be unreachable by its own
		// members once authorisation reads roles from this table.
		const orphanFamilies = await sql<{ id: string; name: string }[]>`
			SELECT f.id, f.name FROM families f
			WHERE NOT EXISTS (
				SELECT 1 FROM family_members m
				WHERE m.family_id = f.id AND m.role = 'admin'
			)
		`;

		if (orphanFamilies.length > 0) {
			console.error('\n⚠️  Families with no admin — these will have no one who can manage them:');
			for (const f of orphanFamilies) console.error(`   ${f.id}  ${f.name}`);
		}

		console.error(`\nImage URLs rewritten: ${imagesRewritten}`);
		console.error(`  ${OLD_IMAGE_PREFIX}<object>`);
		console.error(`  → ${NEW_IMAGE_PREFIX}<object>`);

		if (unexpectedImageUrls.length > 0) {
			console.error(
				`\n⚠️  ${unexpectedImageUrls.length} image URL(s) did not match the expected prefix and were ` +
				`left as-is — check each one, it will 404 if it pointed at MinIO:`
			);
			for (const u of unexpectedImageUrls) console.error(`   ${u}`);
		}
	} finally {
		await sql.end();
	}

	mkdirSync(OUT_DIR, { recursive: true });

	const dataPath = join(OUT_DIR, 'data.sql');
	writeFileSync(dataPath, statements.join('\n'), 'utf8');

	const countsPath = join(OUT_DIR, 'row-counts.json');
	writeFileSync(countsPath, JSON.stringify(counts, null, 2) + '\n', 'utf8');

	const total = Object.values(counts).reduce((a, b) => a + b, 0);
	console.error(`\nWrote ${total} rows to ${dataPath}`);
	console.error(`Row counts written to ${countsPath} (used by migrate:verify)`);
}

main().catch((error) => {
	console.error('\nExport failed:', error instanceof Error ? error.message : error);
	process.exit(1);
});
