import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
	ConversionError,
	NEW_IMAGE_PREFIX,
	OLD_IMAGE_PREFIX,
	buildInsert,
	rewriteImageUrl,
	sqliteString,
	timestampToMillis,
	toSqliteLiteral,
} from './convert.ts';
import type { ColumnKind } from './columns.ts';

/**
 * These tests round-trip values through a real SQLite engine rather than
 * asserting on the generated SQL text, because the thing that matters is what
 * comes back out the other side.
 */
function roundTrip(value: unknown, kind: ColumnKind): unknown {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE t (v)');
	db.exec(`INSERT INTO t (v) VALUES (${toSqliteLiteral(value, kind)})`);
	const row = db.prepare('SELECT v FROM t').get() as { v: unknown };
	db.close();
	return row.v;
}

describe('sqliteString', () => {
	it('doubles single quotes', () => {
		expect(sqliteString("Nan's pie")).toBe("'Nan''s pie'");
	});

	it('rejects NUL bytes rather than silently truncating', () => {
		expect(() => sqliteString('a\0b')).toThrow(ConversionError);
	});
});

describe('text round-trips', () => {
	// The recipe instructions are BlockNote content: apostrophes, newlines,
	// quotes, backslashes, em-dashes and emoji all appear in real data.
	const nasty = [
		"Nan's \"famous\" pie",
		'line one\nline two\r\nline three',
		'C:\\path\\to\\thing — 50% done',
		'Café crème brûlée 🥧🔥',
		"''double'' and '''triple''' quotes",
		'tab\there',
		'100% sure; DROP TABLE recipes;--',
		'',
	];

	for (const value of nasty) {
		it(`preserves ${JSON.stringify(value.slice(0, 30))}`, () => {
			expect(roundTrip(value, 'text')).toBe(value);
		});
	}
});

describe('timestamps', () => {
	it('converts to epoch milliseconds', () => {
		const date = new Date('2024-03-15T08:30:00.000Z');
		expect(timestampToMillis(date)).toBe(date.getTime());
		expect(roundTrip(date, 'timestamp')).toBe(date.getTime());
	});

	it('survives the round-trip back to the same instant', () => {
		const date = new Date('2019-12-31T23:59:59.999Z');
		const stored = roundTrip(date, 'timestamp') as number;
		expect(new Date(stored).toISOString()).toBe(date.toISOString());
	});

	it('rejects unparseable input instead of writing NaN', () => {
		expect(() => timestampToMillis('not a date')).toThrow(ConversionError);
	});
});

describe('booleans', () => {
	it('maps to 1 and 0', () => {
		expect(roundTrip(true, 'boolean')).toBe(1);
		expect(roundTrip(false, 'boolean')).toBe(0);
	});
});

describe('reals', () => {
	it('keeps full precision on bill amounts', () => {
		expect(roundTrip(1234.56, 'real')).toBe(1234.56);
		expect(roundTrip(0.1 + 0.2, 'real')).toBe(0.30000000000000004);
		expect(roundTrip(2.5, 'real')).toBe(2.5);
	});
});

describe('json', () => {
	it('encodes exactly once', () => {
		const stored = roundTrip(['dinner', 'quick'], 'json') as string;
		expect(stored).toBe('["dinner","quick"]');
		expect(JSON.parse(stored)).toEqual(['dinner', 'quick']);
	});

	it('does not double-encode driver-supplied JSON text', () => {
		const stored = roundTrip('{"frequency":"daily"}', 'json') as string;
		expect(JSON.parse(stored)).toEqual({ frequency: 'daily' });
	});

	it('preserves quotes inside JSON values', () => {
		const stored = roundTrip(["Nan's pie"], 'json') as string;
		expect(JSON.parse(stored)).toEqual(["Nan's pie"]);
	});

	it('rejects non-JSON text rather than storing garbage', () => {
		expect(() => toSqliteLiteral('not json at all', 'json')).toThrow(ConversionError);
	});
});

describe('null handling', () => {
	it('keeps NULL distinct from empty string', () => {
		expect(roundTrip(null, 'text')).toBe(null);
		expect(roundTrip('', 'text')).toBe('');
	});
});

describe('rewriteImageUrl', () => {
	it('repoints a stored MinIO URL at R2, preserving the object name', () => {
		expect(rewriteImageUrl('https://home.sinclairs.app/static/clairos/1769396184489-IMG_8968.jpeg'))
			.toBe(NEW_IMAGE_PREFIX + '1769396184489-IMG_8968.jpeg');
	});

	it('preserves object names containing dashes, dots and uuids', () => {
		const name = '1766998728032-f67d20d4-da4d-46b8-a908-efef846315f2.png';
		expect(rewriteImageUrl(OLD_IMAGE_PREFIX + name)).toBe(NEW_IMAGE_PREFIX + name);
	});

	// Anything it does not recognise must come back null so the exporter reports
	// it, rather than being silently migrated into a URL that 404s.
	it.each([
		['https://lh3.googleusercontent.com/a/abc123', 'a Google avatar (users.image)'],
		['https://example.com/static/clairos/x.jpg', 'a different host'],
		['https://home.sinclairs.app/other/clairos/x.jpg', 'a different path prefix'],
		['https://home.sinclairs.app/static/clairos/', 'an empty object name'],
		['https://home.sinclairs.app/static/clairos/nested/x.jpg', 'an unexpected nested key'],
		['http://home.sinclairs.app/static/clairos/x.jpg', 'plain http'],
	])('returns null for %s — %s', (url) => {
		expect(rewriteImageUrl(url)).toBeNull();
	});
});

describe('buildInsert', () => {
	it('round-trips a full recipe row', () => {
		const columns: Record<string, ColumnKind> = {
			id: 'text',
			title: 'text',
			instructions: 'text',
			servings: 'integer',
			is_signature: 'boolean',
			tags: 'json',
			description: 'text',
			created_at: 'timestamp',
		};

		const createdAt = new Date('2021-06-01T12:00:00.000Z');
		const row = {
			id: 'f0e1d2c3',
			title: "Nan's Christmas Pud",
			instructions: "Mix.\nRest 'overnight'.\nBake — 180°C 🔥",
			servings: 8,
			is_signature: true,
			tags: ['dessert', "family favourite"],
			description: null,
			created_at: createdAt,
		};

		const db = new DatabaseSync(':memory:');
		db.exec(
			'CREATE TABLE recipes (id TEXT, title TEXT, instructions TEXT, servings INTEGER, is_signature INTEGER, tags TEXT, description TEXT, created_at INTEGER)'
		);
		db.exec(buildInsert('recipes', columns, row));

		const stored = db.prepare('SELECT * FROM recipes').get() as Record<string, unknown>;
		db.close();

		expect(stored.title).toBe(row.title);
		expect(stored.instructions).toBe(row.instructions);
		expect(stored.servings).toBe(8);
		expect(stored.is_signature).toBe(1);
		expect(JSON.parse(stored.tags as string)).toEqual(row.tags);
		expect(stored.description).toBe(null);
		expect(new Date(stored.created_at as number).toISOString()).toBe(createdAt.toISOString());
	});

	it('names the offending column when conversion fails', () => {
		expect(() =>
			buildInsert('recipes', { servings: 'integer' }, { servings: 'not a number' })
		).toThrow(/recipes\.servings/);
	});
});
