import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getOrCreateVapidKeys, getDebounceMinutes } from '$lib/server/notifications';

export const GET: RequestHandler = async () => {
	const { publicKey } = await getOrCreateVapidKeys();
	return json({
		publicKey,
		debounceMinutes: getDebounceMinutes()
	});
};
