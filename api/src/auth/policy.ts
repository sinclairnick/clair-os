import { and, eq } from 'drizzle-orm';
import {
	bills,
	calendarEvents,
	familyMembers,
	meals,
	recipes,
	reminderAssignees,
	reminders,
	shoppingLists,
	tasks,
} from '../db/schema.ts';
import type { Db } from '../db/index.ts';
import type { FamilyRole } from '../types.ts';

/**
 * Authorisation policy, ported from the OpenFGA model that used to live in
 * api/model.fga.
 *
 * Every tuple that model stored is already present in the database: a family
 * role lives in `family_members.role`, the FGA `owner` relation is the
 * resource's `created_by_id`, and `assignee` is `tasks.assignee_id` or a row in
 * `reminder_assignees`. So the rules below are a direct transcription, with no
 * separate store to keep in sync.
 *
 * One deliberate behavioural improvement: OpenFGA tuples were only ever
 * written, never revoked, so a demoted or removed member kept their old access.
 * Reading roles live from `family_members` makes both take effect immediately.
 */

export type ResourceType =
	| 'family'
	| 'recipe'
	| 'shopping_list'
	| 'task'
	| 'meal'
	| 'calendar_event'
	| 'reminder'
	| 'bill';

export type Permission =
	| 'can_view'
	| 'can_edit'
	| 'can_delete'
	| 'can_complete'
	| 'can_admin'
	| 'can_dismiss'
	| 'can_pay';

/** The facts about a resource that the policy needs in order to decide. */
export interface ResourceFacts {
	familyId: string;
	/** FGA `owner` — the user who created the resource. */
	ownerId: string | null;
	/** FGA `assignee`. Empty for resource types that have no assignees. */
	assigneeIds: string[];
}

/**
 * Look up a user's role in a family. Returns null when they are not a member.
 */
export async function getFamilyRole(
	db: Db,
	userId: string,
	familyId: string
): Promise<FamilyRole | null> {
	const membership = await db.query.familyMembers.findFirst({
		where: and(eq(familyMembers.userId, userId), eq(familyMembers.familyId, familyId)),
		columns: { role: true },
	});

	return (membership?.role as FamilyRole | undefined) ?? null;
}

/**
 * Load the ownership/assignment facts for a resource, or null if it is missing.
 *
 * `meals` and `calendar_events` have no `created_by_id` column, so they have no
 * owner and fall back to family-level rules — which matches how they behaved
 * under FGA, since nothing ever wrote an owner tuple for them.
 */
export async function loadResourceFacts(
	db: Db,
	resourceType: ResourceType,
	resourceId: string
): Promise<ResourceFacts | null> {
	switch (resourceType) {
		case 'family':
			return { familyId: resourceId, ownerId: null, assigneeIds: [] };

		case 'recipe': {
			const row = await db.query.recipes.findFirst({
				where: eq(recipes.id, resourceId),
				columns: { familyId: true, createdById: true },
			});
			return row ? { familyId: row.familyId, ownerId: row.createdById, assigneeIds: [] } : null;
		}

		case 'shopping_list': {
			const row = await db.query.shoppingLists.findFirst({
				where: eq(shoppingLists.id, resourceId),
				columns: { familyId: true, createdById: true },
			});
			return row ? { familyId: row.familyId, ownerId: row.createdById, assigneeIds: [] } : null;
		}

		case 'task': {
			const row = await db.query.tasks.findFirst({
				where: eq(tasks.id, resourceId),
				columns: { familyId: true, createdById: true, assigneeId: true },
			});
			return row
				? {
					familyId: row.familyId,
					ownerId: row.createdById,
					assigneeIds: row.assigneeId ? [row.assigneeId] : [],
				}
				: null;
		}

		case 'reminder': {
			const row = await db.query.reminders.findFirst({
				where: eq(reminders.id, resourceId),
				columns: { familyId: true, createdById: true },
			});
			if (!row) return null;

			const assignees = await db.query.reminderAssignees.findMany({
				where: eq(reminderAssignees.reminderId, resourceId),
				columns: { userId: true },
			});

			return {
				familyId: row.familyId,
				ownerId: row.createdById,
				assigneeIds: assignees.map((a) => a.userId),
			};
		}

		case 'bill': {
			const row = await db.query.bills.findFirst({
				where: eq(bills.id, resourceId),
				columns: { familyId: true, createdById: true },
			});
			return row ? { familyId: row.familyId, ownerId: row.createdById, assigneeIds: [] } : null;
		}

		case 'meal': {
			const row = await db.query.meals.findFirst({
				where: eq(meals.id, resourceId),
				columns: { familyId: true },
			});
			return row ? { familyId: row.familyId, ownerId: null, assigneeIds: [] } : null;
		}

		case 'calendar_event': {
			const row = await db.query.calendarEvents.findFirst({
				where: eq(calendarEvents.id, resourceId),
				columns: { familyId: true },
			});
			return row ? { familyId: row.familyId, ownerId: null, assigneeIds: [] } : null;
		}
	}
}

// ─────────────────────────────────────────────────────────────
// The policy itself — pure, so it can be reasoned about and tested directly
// ─────────────────────────────────────────────────────────────

/** `family.can_view: member or child` — any membership at all. */
export const familyCanView = (role: FamilyRole | null) => role !== null;

/** `family.can_edit: member`, where `member: [user] or admin`. Children excluded. */
export const familyCanEdit = (role: FamilyRole | null) => role === 'admin' || role === 'member';

/** `family.can_admin: admin` */
export const familyCanAdmin = (role: FamilyRole | null) => role === 'admin';

function canEditResource(
	resourceType: ResourceType,
	facts: ResourceFacts,
	userId: string,
	role: FamilyRole | null
): boolean {
	const isOwner = facts.ownerId !== null && facts.ownerId === userId;
	const isAssignee = facts.assigneeIds.includes(userId);

	switch (resourceType) {
		// `shopping_list.can_edit: can_view from family` — deliberately broader
		// than the others: children can edit shopping lists (model.fga:28).
		case 'shopping_list':
			return familyCanView(role);

		// `can_edit: owner or assignee or can_edit from family`
		case 'task':
		case 'reminder':
			return isOwner || isAssignee || familyCanEdit(role);

		case 'family':
			return familyCanEdit(role);

		// `can_edit: owner or can_edit from family`
		default:
			return isOwner || familyCanEdit(role);
	}
}

/**
 * Evaluate a permission. Pure function of the resource facts and the user's
 * role — no I/O.
 */
export function checkPolicy(
	permission: Permission,
	resourceType: ResourceType,
	facts: ResourceFacts,
	userId: string,
	role: FamilyRole | null
): boolean {
	const isOwner = facts.ownerId !== null && facts.ownerId === userId;
	const isAssignee = facts.assigneeIds.includes(userId);

	switch (permission) {
		case 'can_view':
			return familyCanView(role);

		case 'can_edit':
			return canEditResource(resourceType, facts, userId, role);

		// Every type defines `can_delete: owner or can_admin from family`
		case 'can_delete':
			return isOwner || familyCanAdmin(role);

		// `task.can_complete: assignee or can_edit from family`
		case 'can_complete':
			return isAssignee || familyCanEdit(role);

		// `reminder.can_dismiss: assignee or can_edit` (the reminder's own can_edit)
		case 'can_dismiss':
			return isAssignee || canEditResource(resourceType, facts, userId, role);

		// `bill.can_pay: can_edit`
		case 'can_pay':
			return canEditResource(resourceType, facts, userId, role);

		case 'can_admin':
			return familyCanAdmin(role);
	}
}
