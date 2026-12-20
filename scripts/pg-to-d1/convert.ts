import type { ColumnKind } from './columns.ts';

/**
 * Value conversion for the Postgres → D1 migration.
 *
 * This file is deliberately pure and dependency-free so it can be unit-tested
 * directly — the recipes in this database are years of hand-typed work, and
 * silent corruption here is not recoverable from the application's behaviour.
 */

export class ConversionError extends Error {}

/**
 * Encode a JS string as a SQLite string literal.
 *
 * SQLite's only escape inside a single-quoted string is a doubled quote;
 * backslashes, newlines, tabs and multi-byte characters are all literal. That
 * makes the rule simple, but it also means an embedded NUL would silently
 * truncate the value in some clients, so we refuse rather than risk it.
 */
export function sqliteString(value: string): string {
	if (value.includes('\0')) {
		throw new ConversionError('value contains a NUL byte, which SQLite cannot store in a text literal');
	}
	return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Convert a Postgres timestamp to integer epoch milliseconds.
 *
 * The `postgres` driver parses `timestamp without time zone` into a Date using
 * the *client's* timezone. Run the exporter with TZ=UTC (checkTimezone below
 * enforces this) or every date in the app shifts by the local UTC offset.
 */
export function timestampToMillis(value: Date | string | number): number {
	const date =
		value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));

	const millis = date.getTime();
	if (!Number.isFinite(millis)) {
		throw new ConversionError(`unparseable timestamp: ${String(value)}`);
	}
	return millis;
}

/** Refuse to run outside UTC, so timestamps cannot be silently shifted. */
export function checkTimezone(): void {
	if (new Date().getTimezoneOffset() !== 0) {
		throw new ConversionError(
			'Refusing to run outside UTC — Postgres `timestamp without time zone` values are parsed ' +
			'in the local timezone and would be shifted. Re-run with TZ=UTC.'
		);
	}
}

/**
 * Convert one Postgres value into a SQLite literal.
 */
export function toSqliteLiteral(value: unknown, kind: ColumnKind): string {
	if (value === null || value === undefined) return 'NULL';

	switch (kind) {
		case 'text':
			return sqliteString(String(value));

		case 'timestamp':
			return String(timestampToMillis(value as Date | string | number));

		case 'boolean':
			return value ? '1' : '0';

		case 'integer': {
			const n = Number(value);
			if (!Number.isInteger(n)) {
				throw new ConversionError(`expected an integer, got: ${String(value)}`);
			}
			return String(n);
		}

		case 'real': {
			const n = Number(value);
			if (!Number.isFinite(n)) {
				throw new ConversionError(`expected a finite number, got: ${String(value)}`);
			}
			// String(n) round-trips an IEEE-754 double exactly; toFixed would not.
			return String(n);
		}

		case 'json': {
			// The driver already hands back parsed objects for jsonb, so this must
			// stringify exactly once — double-encoding would turn `["a"]` into the
			// string `"[\"a\"]"` and break every tags/recurrence reader.
			if (typeof value === 'string') {
				// Defensive: if the driver ever returns raw JSON text, keep it as-is
				// rather than wrapping it in another layer of quoting.
				try {
					JSON.parse(value);
					return sqliteString(value);
				} catch {
					throw new ConversionError(`json column contained non-JSON text: ${value.slice(0, 80)}`);
				}
			}
			return sqliteString(JSON.stringify(value));
		}
	}
}

// ─────────────────────────────────────────────────────────────
// Image URL rewriting
// ─────────────────────────────────────────────────────────────

/**
 * The URL prefix every stored recipe image currently uses.
 *
 * nginx served `/static/` by stripping the prefix and proxying to MinIO, where
 * `clairos` was the bucket name — so the stored URLs carry both segments.
 */
export const OLD_IMAGE_PREFIX = 'https://home.sinclairs.app/static/clairos/';

/** Where images live once R2 serves them from its own custom domain. */
export const NEW_IMAGE_PREFIX =
	process.env.R2_PUBLIC_URL?.replace(/\/$/, '').concat('/') ?? 'https://static.home.sinclairs.app/';

/**
 * Repoint one stored image URL at R2.
 *
 * Returns null for a URL that does not match the expected prefix, so the caller
 * can report it rather than silently migrating a URL that will 404. Only
 * `recipes.image_url` is rewritten — `users.image` holds Google avatar URLs on
 * an external host and must be left alone.
 */
export function rewriteImageUrl(url: string): string | null {
	if (!url.startsWith(OLD_IMAGE_PREFIX)) return null;

	const objectName = url.slice(OLD_IMAGE_PREFIX.length);
	if (!objectName || objectName.includes('/')) return null;

	return NEW_IMAGE_PREFIX + objectName;
}

/** Build a single `INSERT OR REPLACE` statement for one row. */
export function buildInsert(
	table: string,
	columns: Record<string, ColumnKind>,
	row: Record<string, unknown>
): string {
	const names = Object.keys(columns);
	const values = names.map((name) => {
		try {
			return toSqliteLiteral(row[name], columns[name]);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new ConversionError(`${table}.${name}: ${reason}`);
		}
	});

	const quotedNames = names.map((n) => `"${n}"`).join(', ');
	return `INSERT OR REPLACE INTO "${table}" (${quotedNames}) VALUES (${values.join(', ')});`;
}
