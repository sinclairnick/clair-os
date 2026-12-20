import { Hono } from 'hono';
import { pushSubscriptions } from '../db/schema.ts';
import { eq, and } from 'drizzle-orm';
import { requireAuth } from '../auth/index.ts';
import type { AppEnv } from '../types.ts';

/**
 * Subscription bookkeeping only.
 *
 * Sending notifications lived in the Sidequest worker, which does not exist on
 * Workers; the `web-push` library is Node-only and has been removed with it.
 * These endpoints are kept so the frontend prompt and service worker keep
 * working and subscriptions keep accumulating — when notifications return, it
 * will be as a cron-triggered `scheduled()` handler using a WebCrypto VAPID
 * implementation, and the subscriptions will already be here.
 */
const pushRouter = new Hono<AppEnv>();

// Get VAPID public key
pushRouter.get('/key', (c) => {
	return c.json({ publicKey: c.env.VAPID_PUBLIC_KEY ?? '' });
});

// Subscribe to push notifications
pushRouter.post('/subscribe', requireAuth, async (c) => {
	const db = c.get('db');
	const user = c.get('user');

	const subscription = await c.req.json();

	if (!subscription || !subscription.endpoint || !subscription.keys) {
		return c.json({ error: 'Invalid subscription object' }, 400);
	}

	try {
		// Save subscription to DB
		await db.insert(pushSubscriptions).values({
			userId: user.id,
			endpoint: subscription.endpoint,
			p256dh: subscription.keys.p256dh,
			auth: subscription.keys.auth,
			userAgent: c.req.header('user-agent'),
		}).onConflictDoUpdate({
			target: pushSubscriptions.endpoint,
			set: {
				userId: user.id,
				p256dh: subscription.keys.p256dh,
				auth: subscription.keys.auth,
				updatedAt: new Date(),
			}
		});

		return c.json({ success: true });
	} catch (error) {
		console.error('Error saving push subscription:', error);
		return c.json({ error: 'Failed to save subscription' }, 500);
	}
});

// Unsubscribe from push notifications
pushRouter.post('/unsubscribe', requireAuth, async (c) => {
	const db = c.get('db');
	const user = c.get('user');

	const { endpoint } = await c.req.json();
	if (!endpoint) return c.json({ error: 'Endpoint required' }, 400);

	try {
		await db.delete(pushSubscriptions)
			.where(and(
				eq(pushSubscriptions.userId, user.id),
				eq(pushSubscriptions.endpoint, endpoint)
			));

		return c.json({ success: true });
	} catch (error) {
		console.error('Error deleting push subscription:', error);
		return c.json({ error: 'Failed to delete subscription' }, 500);
	}
});

export { pushRouter };
