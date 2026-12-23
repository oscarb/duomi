import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { upsertPushSubscription, removePushSubscription } from '$lib/server/notifications';

export const POST: RequestHandler = async ({ request, cookies }) => {
	const body = await request.json();
	const { subscription } = body ?? {};

	if (
		!subscription ||
		typeof subscription.endpoint !== 'string' ||
		!subscription.endpoint ||
		typeof subscription.keys?.p256dh !== 'string' ||
		!subscription.keys?.p256dh ||
		typeof subscription.keys?.auth !== 'string' ||
		!subscription.keys?.auth
	) {
		return json({ error: 'Invalid subscription payload' }, { status: 400 });
	}

	const subId = await upsertPushSubscription(subscription);

	cookies.set('duomi_sub_id', String(subId), {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		maxAge: 60 * 60 * 24 * 365 // 1 year
	});

	return json({ success: true });
};

export const DELETE: RequestHandler = async ({ request, cookies }) => {
	const body = await request.json();
	const endpoint = body?.endpoint;

	if (typeof endpoint !== 'string' || !endpoint) {
		return json({ error: 'Missing endpoint' }, { status: 400 });
	}

	await removePushSubscription(endpoint);
	cookies.delete('duomi_sub_id', { path: '/' });
	return json({ success: true });
};
