/**
 * Verify a completed Postgres → D1 migration.
 *
 * Compares the two databases directly. Row counts alone would only catch
 * dropped rows, so every hand-authored table also gets a full value-by-value
 * diff — that is what catches escaping corruption, truncation, timezone shifts
 * and JSON double-encoding.
 *
 * Run BEFORE moving any DNS:
 *
 *   TZ=UTC DATABASE_URL=postgres://... pnpm migrate:verify
 *   TZ=UTC DATABASE_URL=postgres://... pnpm migrate:verify -- --local
 *
 * Exits non-zero if anything differs.
 */
import { execFileSync } from 'node:child_process';
import postgres from 'postgres';
import { HUMAN_AUTHORED, PRIMARY_KEYS, TABLES, type ColumnKind } from './pg-to-d1/columns.ts';
import { checkTimezone, rewriteImageUrl, timestampToMillis } from './pg-to-d1/convert.ts';

const D1_NAME = process.env.D1_NAME ?? 'clairos';
const REMOTE = !process.argv.includes('--local');
const MAX_REPORTED = 10;

/** Normalise a value from either database into one comparable JS form. */
function canonical(value: unknown, kind: ColumnKind): string {
	if (value === null || value === undefined) return '\x00NULL';

	switch (kind) {
		case 'text':
			return String(value);
		case 'timestamp':
			return String(timestampToMillis(value as Date | string | number));
		case 'boolean':
			// Postgres gives true/false, D1 gives 1/0.
			return value === true || value === 1 || value === '1' ? 'true' : 'false';
		case 'integer':
		case 'real':
			return String(Number(value));
		case 'json': {
			const parsed = typeof value === 'string' ? JSON.parse(value) : value;
			return stableStringify(parsed);
		}
	}
}

/** JSON.stringify with sorted object keys, so key order never causes a false diff. */
function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;

	const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0
	);
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Query D1 through wrangler, which is the only supported remote read path. */
function queryD1(command: string): Record<string, unknown>[] {
	const args = ['wrangler', 'd1', 'execute', D1_NAME, REMOTE ? '--remote' : '--local', '--json', '--command', command];

	const stdout = execFileSync('pnpm', ['exec', ...args], {
		encoding: 'utf8',
		maxBuffer: 512 * 1024 * 1024,
	});

	// wrangler prints a banner before the JSON payload.
	const jsonStart = stdout.indexOf('[');
	if (jsonStart === -1) throw new Error(`unexpected wrangler output:\n${stdout}`);

	const parsed = JSON.parse(stdout.slice(jsonStart)) as Array<{ results: Record<string, unknown>[] }>;
	return parsed[0]?.results ?? [];
}

function keyOf(row: Record<string, unknown>, keyCols: string[]): string {
	return keyCols.map((c) => String(row[c])).join('');
}

/**
 * Report a difference by showing a window around the first character that
 * actually differs.
 *
 * Printing the first N characters of each side is useless for the values that
 * matter most here: recipe `instructions` are multi-kilobyte BlockNote JSON, so
 * a difference near the end renders as two identical-looking excerpts.
 */
function describeDifference(pgValue: string, d1Value: string): string {
	let i = 0;
	while (i < pgValue.length && i < d1Value.length && pgValue[i] === d1Value[i]) i++;

	const CONTEXT = 60;
	const start = Math.max(0, i - CONTEXT);
	const window = (s: string) => {
		const excerpt = s.slice(start, i + CONTEXT);
		return (start > 0 ? '…' : '') + excerpt + (i + CONTEXT < s.length ? '…' : '');
	};

	const lengths =
		pgValue.length === d1Value.length
			? `both ${pgValue.length} chars`
			: `Postgres ${pgValue.length} chars, D1 ${d1Value.length} chars`;

	return (
		`    first difference at character ${i} (${lengths})\n` +
		`    Postgres: ${JSON.stringify(window(pgValue))}\n` +
		`    D1      : ${JSON.stringify(window(d1Value))}`
	);
}

async function main() {
	checkTimezone();

	const connectionString = process.env.DATABASE_URL;
	if (!connectionString) throw new Error('DATABASE_URL is required');

	const sql = postgres(connectionString, { max: 1 });
	const problems: string[] = [];

	try {
		for (const spec of TABLES) {
			const columnNames = Object.keys(spec.columns);
			const keyCols = PRIMARY_KEYS[spec.table];
			const selectList = columnNames.map((c) => `"${c}"`).join(', ');

			const pgRows = await sql.unsafe<Record<string, unknown>[]>(
				`SELECT ${selectList} FROM "${spec.table}"`
			);
			const d1Rows = queryD1(`SELECT ${selectList} FROM "${spec.table}"`);

			// 1. Row counts
			if (pgRows.length !== d1Rows.length) {
				problems.push(
					`${spec.table}: row count differs — Postgres ${pgRows.length}, D1 ${d1Rows.length}`
				);
			} else {
				console.error(`${spec.table.padEnd(24)} ${String(pgRows.length).padStart(6)} rows ✓`);
			}

			// 2. Full content diff for hand-authored data
			if (!HUMAN_AUTHORED.includes(spec.table)) continue;

			const d1ByKey = new Map(d1Rows.map((r) => [keyOf(r, keyCols), r]));
			let reported = 0;

			for (const pgRow of pgRows) {
				const key = keyOf(pgRow, keyCols);
				const d1Row = d1ByKey.get(key);

				if (!d1Row) {
					problems.push(`${spec.table}[${key}]: missing from D1`);
					continue;
				}

				for (const column of columnNames) {
					let pgValue: string;
					let d1Value: string;
					try {
						// recipes.image_url is deliberately rewritten to point at R2, so
						// compare the Postgres side through the same transform. A URL the
						// rewrite did not recognise is compared unchanged, which correctly
						// fails if the migration altered it anyway.
						const pgRaw =
							spec.table === 'recipes' && column === 'image_url' && typeof pgRow[column] === 'string'
								? (rewriteImageUrl(pgRow[column] as string) ?? pgRow[column])
								: pgRow[column];

						pgValue = canonical(pgRaw, spec.columns[column]);
						d1Value = canonical(d1Row[column], spec.columns[column]);
					} catch (error) {
						problems.push(
							`${spec.table}[${key}].${column}: could not compare — ${error instanceof Error ? error.message : error}`
						);
						continue;
					}

					if (pgValue !== d1Value && reported < MAX_REPORTED) {
						reported++;
						problems.push(
							`${spec.table}[${key}].${column} differs:\n` + describeDifference(pgValue, d1Value)
						);
					}
				}
			}
		}
	} finally {
		await sql.end();
	}

	if (problems.length > 0) {
		console.error(`\n❌ ${problems.length} problem(s) found:\n`);
		for (const p of problems) console.error(`  ${p}`);
		process.exit(1);
	}

	console.error('\n✅ Row counts match and all hand-authored content is byte-identical.');
}

main().catch((error) => {
	console.error('\nVerification failed:', error instanceof Error ? error.message : error);
	process.exit(1);
});
