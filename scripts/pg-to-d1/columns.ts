/**
 * Table + column definitions for the Postgres → D1 migration, and the type
 * conversion rules for each column.
 *
 * Tables are listed in foreign-key dependency order; the emitted SQL must be
 * applied in exactly this sequence.
 */

export type ColumnKind =
	/** Text, uuid, and anything else that becomes a quoted SQLite string. */
	| 'text'
	/** Postgres `timestamp` → integer epoch milliseconds. */
	| 'timestamp'
	/** Postgres `boolean` → 0 / 1. */
	| 'boolean'
	/** Postgres `integer` → integer. */
	| 'integer'
	/** Postgres `double precision` → real, at full precision. */
	| 'real'
	/** Postgres `jsonb` → JSON text, encoded exactly once. */
	| 'json';

export interface TableSpec {
	table: string;
	columns: Record<string, ColumnKind>;
}

/**
 * Primary key columns per table, used to align rows between the two databases
 * when diffing. Composite where the table has no surrogate id.
 */
export const PRIMARY_KEYS: Record<string, string[]> = {
	users: ['id'],
	sessions: ['id'],
	accounts: ['id'],
	verifications: ['id'],
	families: ['id'],
	family_members: ['user_id', 'family_id'],
	family_invites: ['id'],
	recipes: ['id'],
	ingredient_groups: ['id'],
	recipe_ingredients: ['id'],
	user_favorite_recipes: ['user_id', 'recipe_id'],
	shopping_lists: ['id'],
	shopping_items: ['id'],
	tasks: ['id'],
	meals: ['id'],
	calendar_events: ['id'],
	reminders: ['id'],
	reminder_assignees: ['reminder_id', 'user_id'],
	bills: ['id'],
	push_subscriptions: ['id'],
	entity_links: ['id'],
};

/**
 * Tables holding irreplaceable hand-authored content. These get a full
 * value-by-value diff rather than just a row count — this is the check that
 * catches escaping corruption, truncation, and encoding damage in recipe text.
 */
export const HUMAN_AUTHORED = [
	'recipes',
	'recipe_ingredients',
	'ingredient_groups',
	'shopping_lists',
	'shopping_items',
	'tasks',
	'bills',
	'reminders',
	'meals',
	'calendar_events',
	'families',
	'family_members',
];

export const TABLES: TableSpec[] = [
	{
		table: 'users',
		columns: {
			id: 'text',
			email: 'text',
			name: 'text',
			email_verified: 'boolean',
			image: 'text',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'sessions',
		columns: {
			id: 'text',
			user_id: 'text',
			token: 'text',
			expires_at: 'timestamp',
			ip_address: 'text',
			user_agent: 'text',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'accounts',
		columns: {
			id: 'text',
			user_id: 'text',
			account_id: 'text',
			provider_id: 'text',
			access_token: 'text',
			refresh_token: 'text',
			access_token_expires_at: 'timestamp',
			refresh_token_expires_at: 'timestamp',
			scope: 'text',
			id_token: 'text',
			password: 'text',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'verifications',
		columns: {
			id: 'text',
			identifier: 'text',
			value: 'text',
			expires_at: 'timestamp',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'families',
		columns: {
			id: 'text',
			name: 'text',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'family_members',
		columns: {
			user_id: 'text',
			family_id: 'text',
			display_name: 'text',
			color: 'text',
			role: 'text',
			joined_at: 'timestamp',
		},
	},
	{
		table: 'family_invites',
		columns: {
			id: 'text',
			family_id: 'text',
			code: 'text',
			role: 'text',
			created_by_id: 'text',
			expires_at: 'timestamp',
			max_uses: 'integer',
			uses: 'integer',
			created_at: 'timestamp',
		},
	},
	{
		table: 'recipes',
		columns: {
			id: 'text',
			family_id: 'text',
			title: 'text',
			description: 'text',
			servings: 'integer',
			yield: 'text',
			prep_time_minutes: 'integer',
			cook_time_minutes: 'integer',
			instructions: 'text',
			image_url: 'text',
			is_signature: 'boolean',
			tags: 'json',
			created_by_id: 'text',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'ingredient_groups',
		columns: {
			id: 'text',
			recipe_id: 'text',
			name: 'text',
			sort_order: 'integer',
		},
	},
	{
		table: 'recipe_ingredients',
		columns: {
			id: 'text',
			recipe_id: 'text',
			group_id: 'text',
			name: 'text',
			quantity: 'real',
			unit: 'text',
			notes: 'text',
			category: 'text',
			sort_order: 'integer',
		},
	},
	{
		table: 'user_favorite_recipes',
		columns: {
			user_id: 'text',
			recipe_id: 'text',
			created_at: 'timestamp',
		},
	},
	{
		table: 'shopping_lists',
		columns: {
			id: 'text',
			family_id: 'text',
			name: 'text',
			status: 'text',
			pinned: 'boolean',
			notes: 'text',
			created_by_id: 'text',
			created_at: 'timestamp',
			completed_at: 'timestamp',
		},
	},
	{
		table: 'shopping_items',
		columns: {
			id: 'text',
			list_id: 'text',
			name: 'text',
			quantity: 'real',
			unit: 'text',
			category: 'text',
			checked: 'boolean',
			added_by_id: 'text',
			source_recipe_id: 'text',
			notes: 'text',
			sort_order: 'integer',
		},
	},
	{
		table: 'tasks',
		columns: {
			id: 'text',
			family_id: 'text',
			title: 'text',
			description: 'text',
			assignee_id: 'text',
			created_by_id: 'text',
			priority: 'text',
			status: 'text',
			due_date: 'timestamp',
			recurrence: 'json',
			estimated_minutes: 'integer',
			tags: 'json',
			created_at: 'timestamp',
			completed_at: 'timestamp',
		},
	},
	{
		table: 'meals',
		columns: {
			id: 'text',
			family_id: 'text',
			recipe_id: 'text',
			title: 'text',
			meal_type: 'text',
			scheduled_for: 'timestamp',
			servings: 'integer',
			notes: 'text',
			created_at: 'timestamp',
		},
	},
	{
		table: 'calendar_events',
		columns: {
			id: 'text',
			family_id: 'text',
			title: 'text',
			description: 'text',
			start_time: 'timestamp',
			end_time: 'timestamp',
			all_day: 'boolean',
			member_ids: 'json',
			linked_entity_type: 'text',
			linked_entity_id: 'text',
			color: 'text',
			location: 'text',
			created_at: 'timestamp',
		},
	},
	{
		table: 'reminders',
		columns: {
			id: 'text',
			family_id: 'text',
			title: 'text',
			description: 'text',
			remind_at: 'timestamp',
			source: 'text',
			source_entity_type: 'text',
			source_entity_id: 'text',
			recurrence: 'json',
			next_occurrence: 'timestamp',
			dismissed: 'boolean',
			notified_at: 'timestamp',
			created_by_id: 'text',
			created_at: 'timestamp',
		},
	},
	{
		table: 'reminder_assignees',
		columns: {
			reminder_id: 'text',
			user_id: 'text',
		},
	},
	{
		table: 'bills',
		columns: {
			id: 'text',
			family_id: 'text',
			name: 'text',
			description: 'text',
			amount: 'real',
			currency: 'text',
			due_date: 'timestamp',
			frequency: 'text',
			recurrence_end_date: 'timestamp',
			status: 'text',
			paid_at: 'timestamp',
			paid_by_id: 'text',
			reminder_id: 'text',
			reminder_days_before: 'integer',
			created_by_id: 'text',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'push_subscriptions',
		columns: {
			id: 'text',
			user_id: 'text',
			endpoint: 'text',
			p256dh: 'text',
			auth: 'text',
			user_agent: 'text',
			created_at: 'timestamp',
			updated_at: 'timestamp',
		},
	},
	{
		table: 'entity_links',
		columns: {
			id: 'text',
			source_type: 'text',
			source_id: 'text',
			target_type: 'text',
			target_id: 'text',
			relationship: 'text',
			metadata: 'json',
			created_at: 'timestamp',
		},
	},
];
