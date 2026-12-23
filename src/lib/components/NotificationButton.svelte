<script lang="ts">
	import { browser } from '$app/environment';
	import { getContext } from 'svelte';
	import { toasts } from '$lib/toasts.svelte';

	const { t } = getContext<{
		t: (key: string, params?: Record<string, string>) => string;
	}>('i18n');

	let isSupported = $state(false);
	let isSubscribed = $state(false);
	let permission = $state<NotificationPermission>('default');
	let busy = $state(false);
	let currentEndpoint = $state<string | null>(null);

	function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
		const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
		const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
		const rawData = window.atob(base64);
		const buffer = new ArrayBuffer(rawData.length);
		const outputArray = new Uint8Array(buffer);
		for (let i = 0; i < rawData.length; ++i) {
			outputArray[i] = rawData.charCodeAt(i);
		}
		return outputArray;
	}

	async function syncState() {
		if (!browser) return;
		const supported =
			'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
		isSupported = supported;

		if (!supported) return;
		permission = Notification.permission;

		try {
			const reg = await navigator.serviceWorker.getRegistration();
			const sub = reg ? await reg.pushManager.getSubscription() : null;
			isSubscribed = Boolean(sub);
			currentEndpoint = sub?.endpoint ?? null;
		} catch {
			isSubscribed = false;
			currentEndpoint = null;
		}
	}

	$effect(() => {
		if (browser) {
			syncState();
		}
	});

	async function toggleNotifications() {
		if (busy) return;

		await syncState();

		if (!isSupported) {
			toasts.show(t('notificationsUnsupported'), 'error');
			return;
		}

		if (permission === 'denied') {
			toasts.show(t('notificationsBlocked'), 'error');
			return;
		}

		busy = true;
		try {
			if (isSubscribed) {
				const reg = await navigator.serviceWorker.getRegistration();
				const sub = reg ? await reg.pushManager.getSubscription() : null;
				const endpoint = sub?.endpoint ?? currentEndpoint;

				if (endpoint) {
					await fetch('/api/push/subscribe', {
						method: 'DELETE',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ endpoint })
					});
				}
				if (sub) {
					await sub.unsubscribe();
				}

				isSubscribed = false;
				currentEndpoint = null;
				toasts.show(t('notificationsDisabled'), 'success');
			} else {
				const result = await Notification.requestPermission();
				permission = result;
				if (result === 'denied') {
					toasts.show(t('notificationsBlocked'), 'error');
					return;
				}
				if (result !== 'granted') {
					return;
				}

				const configRes = await fetch('/api/push/config');
				if (!configRes.ok) throw new Error('Failed to load push config');
				const { publicKey } = await configRes.json();

				const reg = await navigator.serviceWorker.ready;
				let sub = await reg.pushManager.getSubscription();
				if (!sub) {
					sub = await reg.pushManager.subscribe({
						userVisibleOnly: true,
						applicationServerKey: urlBase64ToUint8Array(publicKey)
					});
				}

				const subRes = await fetch('/api/push/subscribe', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						subscription: sub.toJSON()
					})
				});
				if (!subRes.ok) throw new Error('Failed to save subscription');

				isSubscribed = true;
				currentEndpoint = sub.endpoint;
				toasts.show(t('notificationsEnabled'), 'success');
			}
		} catch (err) {
			console.error('Failed to toggle push notifications:', err);
			toasts.show(t('notificationsError'), 'error');
		} finally {
			busy = false;
		}
	}

	let buttonLabel = $derived(isSubscribed ? t('notificationsDisable') : t('notificationsEnable'));
</script>

<button
	type="button"
	onclick={toggleNotifications}
	disabled={busy}
	class="flex items-center justify-center w-9 h-9 rounded-full text-white/80 hover:text-white hover:bg-white/15 transition-colors cursor-pointer disabled:opacity-50"
	aria-label={buttonLabel}
	aria-pressed={isSubscribed}
	title={buttonLabel}
>
	<span class="material-symbols-outlined text-[20px]">
		{isSubscribed ? 'notifications_active' : 'notifications_off'}
	</span>
</button>
