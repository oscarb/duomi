/// <reference lib="webworker" />
import { build, files, version } from '$service-worker';

const CACHE = `cache-${version}`;
const ASSETS = [...build, ...files];

self.addEventListener('install', (event: any) => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(ASSETS))
			.then(() => {
				(self as any).skipWaiting();
			})
	);
});

self.addEventListener('activate', (event: any) => {
	event.waitUntil(
		caches.keys().then(async (keys) => {
			for (const key of keys) {
				if (key !== CACHE) await caches.delete(key);
			}
			await (self as any).clients.claim();
		})
	);
});

self.addEventListener('fetch', (event: any) => {
	if (event.request.method !== 'GET') return;

	const url = new URL(event.request.url);
	const isHttp = url.protocol.startsWith('http');
	const isLocal = url.hostname === self.location.hostname;

	if (isHttp && isLocal) {
		const isAsset = ASSETS.includes(url.pathname);

		if (isAsset) {
			// Cache-first for build and static assets
			event.respondWith(
				caches.match(event.request).then((cachedResponse) => {
					return cachedResponse || fetch(event.request);
				})
			);
		} else {
			// Network-first for pages and other dynamic resources
			event.respondWith(
				fetch(event.request)
					.then((response) => {
						// Don't cache dynamic API endpoints, only SvelteKit pages
						if (!url.pathname.startsWith('/api') && response.status === 200) {
							const responseCopy = response.clone();
							caches.open(CACHE).then((cache) => {
								cache.put(event.request, responseCopy);
							});
						}
						return response;
					})
					.catch(() => {
						// Fallback to cache if offline
						return caches.match(event.request).then((cachedResponse) => {
							if (cachedResponse) return cachedResponse;
							throw new Error('Offline and resource not in cache');
						});
					})
			);
		}
	}
});

self.addEventListener('push', (event: any) => {
	if (!event.data) return;

	let data: { title?: string; body?: string; url?: string } = {};
	try {
		data = event.data.json();
	} catch {
		data = { title: 'Duomi', body: event.data.text() };
	}

	const title = data.title || 'Duomi';
	const options: NotificationOptions = {
		body: data.body || '',
		icon: '/icon-192.png',
		badge: '/icon-192.png',
		data: { url: data.url || '/' }
	};

	event.waitUntil((self as any).registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event: any) => {
	event.notification.close();
	const targetUrl = event.notification.data?.url || '/';

	event.waitUntil(
		(self as any).clients
			.matchAll({ type: 'window', includeUncontrolled: true })
			.then((clientList: any[]) => {
				for (const client of clientList) {
					if ('focus' in client) {
						client.navigate(targetUrl);
						return client.focus();
					}
				}
				return (self as any).clients.openWindow(targetUrl);
			})
	);
});
