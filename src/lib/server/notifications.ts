import * as webpushModule from 'web-push';
import type webpushTypes from 'web-push';
import { eq } from 'drizzle-orm';
import { db } from './db';
import { notificationState, pushSubscriptions } from './db/schema';
import { getResolvedMonthlyIncomes, getActiveExpensesForMonth } from './db/queries';
import { calculateSettlement } from '$lib/calculations';
import { translate } from '$lib/translations';

const webpush: typeof webpushTypes = (webpushModule as any).default ?? webpushModule;

const STATE_ID = 1;
const DEFAULT_DEBOUNCE_MINUTES = 15;
const DEFAULT_VAPID_SUBJECT = 'mailto:noreply@duomi.local';

export type PersonKey = 'A' | 'B';

export interface SettlementSnapshot {
	year: number;
	month: number;
	payer: PersonKey | null;
	amount: number;
}

export interface PushSubscriptionInput {
	endpoint: string;
	keys: {
		p256dh: string;
		auth: string;
	};
}

let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerInitialized = false;

export function getEditingSubscriptionId(cookies: { get(name: string): string | undefined }): number | null {
	const value = cookies.get('duomi_sub_id');
	if (!value) return null;
	const parsed = parseInt(value, 10);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function getDebounceMinutes(): number {
	const raw = process.env.NOTIFICATION_DEBOUNCE_MINUTES;
	if (raw === undefined || raw.trim() === '') return DEFAULT_DEBOUNCE_MINUTES;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DEBOUNCE_MINUTES;
	return parsed;
}

export function getDebounceMs(): number {
	return Math.round(getDebounceMinutes() * 60 * 1000);
}

function clearPendingTimer() {
	if (pendingTimer) {
		clearTimeout(pendingTimer);
		pendingTimer = null;
	}
}

export function resetNotificationTimerForTests() {
	clearPendingTimer();
	schedulerInitialized = false;
}

function scheduleTimer(delayMs: number) {
	clearPendingTimer();
	pendingTimer = setTimeout(() => {
		pendingTimer = null;
		flushPendingNotification().catch((err) => {
			console.error('Failed to flush pending push notification:', err);
		});
	}, Math.max(0, delayMs));
	// Allow Node/test processes to exit cleanly even if a debounce timer is armed
	if (typeof pendingTimer === 'object' && 'unref' in pendingTimer) {
		pendingTimer.unref();
	}
}

async function ensureStateRow() {
	let row = await db
		.select()
		.from(notificationState)
		.where(eq(notificationState.id, STATE_ID))
		.get();

	if (!row) {
		await db
			.insert(notificationState)
			.values({ id: STATE_ID })
			.onConflictDoNothing()
			.run();
		row = await db
			.select()
			.from(notificationState)
			.where(eq(notificationState.id, STATE_ID))
			.get();
	}

	return row!;
}

export async function getOrCreateVapidKeys(): Promise<{ publicKey: string; privateKey: string; subject: string }> {
	const subject = process.env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT;
	const envPublic = process.env.VAPID_PUBLIC_KEY?.trim();
	const envPrivate = process.env.VAPID_PRIVATE_KEY?.trim();

	if (envPublic && envPrivate) {
		return { publicKey: envPublic, privateKey: envPrivate, subject };
	}

	const state = await ensureStateRow();
	if (state.vapidPublicKey && state.vapidPrivateKey) {
		return {
			publicKey: state.vapidPublicKey,
			privateKey: state.vapidPrivateKey,
			subject
		};
	}

	const generated = webpush.generateVAPIDKeys();
	await db
		.update(notificationState)
		.set({
			vapidPublicKey: generated.publicKey,
			vapidPrivateKey: generated.privateKey
		})
		.where(eq(notificationState.id, STATE_ID))
		.run();

	return {
		publicKey: generated.publicKey,
		privateKey: generated.privateKey,
		subject
	};
}

export async function getCurrentMonthSettlement(): Promise<SettlementSnapshot> {
	const now = new Date();
	const year = now.getFullYear();
	const month = now.getMonth() + 1;

	const resolvedIncome = await getResolvedMonthlyIncomes(year, month);
	const activeExpenses = await getActiveExpensesForMonth(year, month);

	const mappedExpenses = activeExpenses.map((e) => ({
		id: e.id,
		name: e.name,
		paidBy: e.paidBy,
		splitType: e.splitType,
		staticSplitRatio: e.staticSplitRatio,
		amount: e.amount
	}));

	const settlement = calculateSettlement(
		resolvedIncome.totalIncomeA,
		resolvedIncome.totalIncomeB,
		mappedExpenses
	);

	return {
		year,
		month,
		payer: settlement.payer,
		amount: settlement.amount
	};
}

function isSameSettlement(
	state: typeof notificationState.$inferSelect,
	current: SettlementSnapshot
): boolean {
	return (
		state.lastNotifiedYear === current.year &&
		state.lastNotifiedMonth === current.month &&
		state.lastNotifiedPayer === current.payer &&
		state.lastNotifiedAmount === current.amount
	);
}

export async function upsertPushSubscription(subscription: PushSubscriptionInput): Promise<number> {
	const nowIso = new Date().toISOString();
	const row = await db
		.insert(pushSubscriptions)
		.values({
			endpoint: subscription.endpoint,
			p256dh: subscription.keys.p256dh,
			auth: subscription.keys.auth,
			createdAt: nowIso
		})
		.onConflictDoUpdate({
			target: pushSubscriptions.endpoint,
			set: {
				p256dh: subscription.keys.p256dh,
				auth: subscription.keys.auth
			}
		})
		.returning({ id: pushSubscriptions.id })
		.get();

	return row.id;
}

export async function removePushSubscription(endpoint: string) {
	await db
		.delete(pushSubscriptions)
		.where(eq(pushSubscriptions.endpoint, endpoint))
		.run();
}

export async function scheduleSettlementNotification(editingSubscriptionId?: number | null) {
	const state = await ensureStateRow();
	const current = await getCurrentMonthSettlement();

	if (isSameSettlement(state, current)) {
		const hadPending = state.pendingDueAt !== null;
		if (hadPending) {
			clearPendingTimer();
			await db
				.update(notificationState)
				.set({
					pendingDueAt: null,
					pendingExcludeSubId: null
				})
				.where(eq(notificationState.id, STATE_ID))
				.run();
		}
		return { scheduled: false, cancelled: hadPending };
	}

	const delayMs = getDebounceMs();
	const dueAt = Date.now() + delayMs;

	let nextExcludeSubId: number | null = editingSubscriptionId ?? null;
	if (state.pendingDueAt !== null) {
		if (
			state.pendingExcludeSubId === null ||
			nextExcludeSubId === null ||
			state.pendingExcludeSubId !== nextExcludeSubId
		) {
			nextExcludeSubId = null;
		}
	}

	await db
		.update(notificationState)
		.set({
			pendingDueAt: dueAt,
			pendingExcludeSubId: nextExcludeSubId
		})
		.where(eq(notificationState.id, STATE_ID))
		.run();

	scheduleTimer(delayMs);

	return { scheduled: true, dueAt, excludeSubId: nextExcludeSubId };
}

function getDefaultCurrency(locale: string): string {
	const defaults: Record<string, string> = {
		'sv-SE': 'SEK',
		'en-US': 'USD',
		'de-DE': 'EUR',
		'fr-FR': 'EUR',
		'it-IT': 'EUR',
		'es-ES': 'EUR',
		'nl-NL': 'EUR',
		'fi-FI': 'EUR',
		'en-IE': 'EUR'
	};
	return defaults[locale] || 'USD';
}

export function buildNotificationPayload(settlement: SettlementSnapshot): {
	title: string;
	body: string;
	url: string;
} {
	const locale = process.env.LOCALE || 'en-US';
	const currency = process.env.CURRENCY || getDefaultCurrency(locale);
	const personAName = process.env.PUBLIC_PERSON_A_NAME || 'Partner A';
	const personBName = process.env.PUBLIC_PERSON_B_NAME || 'Partner B';

	const title = translate(locale, 'pushNotificationTitle');

	if (!settlement.payer || settlement.amount <= 0) {
		return {
			title,
			body: translate(locale, 'pushNotificationSettled'),
			url: '/'
		};
	}

	const formatter = new Intl.NumberFormat(locale, {
		style: 'currency',
		currency,
		maximumFractionDigits: 0
	});

	const payerName = settlement.payer === 'A' ? personAName : personBName;
	const receiverName = settlement.payer === 'A' ? personBName : personAName;
	const amount = formatter.format(Math.round(settlement.amount));

	return {
		title,
		body: translate(locale, 'pushNotificationBody', {
			payer: payerName,
			receiver: receiverName,
			amount
		}),
		url: '/'
	};
}

export async function flushPendingNotification(options?: {
	force?: boolean;
	sendFn?: (
		subscription: webpushTypes.PushSubscription,
		payload?: string | Buffer | null,
		options?: webpushTypes.RequestOptions
	) => Promise<webpushTypes.SendResult>;
}) {
	const state = await ensureStateRow();
	if (state.pendingDueAt === null) {
		return { sent: 0, removed: 0, skipped: true };
	}

	const remainingMs = state.pendingDueAt - Date.now();
	if (!options?.force && remainingMs > 0) {
		scheduleTimer(remainingMs);
		return { sent: 0, removed: 0, skipped: true };
	}

	clearPendingTimer();
	const current = await getCurrentMonthSettlement();

	if (isSameSettlement(state, current)) {
		await db
			.update(notificationState)
			.set({
				pendingDueAt: null,
				pendingExcludeSubId: null
			})
			.where(eq(notificationState.id, STATE_ID))
			.run();
		return { sent: 0, removed: 0, skipped: true };
	}

	const allSubs = await db.select().from(pushSubscriptions).all();
	const targetSubs = allSubs.filter((sub) => {
		if (state.pendingExcludeSubId !== null) {
			return sub.id !== state.pendingExcludeSubId;
		}
		return true;
	});

	let sent = 0;
	let removed = 0;

	if (targetSubs.length > 0) {
		const vapid = await getOrCreateVapidKeys();
		const sendFn = options?.sendFn ?? webpush.sendNotification.bind(webpush);
		const payload = JSON.stringify(buildNotificationPayload(current));

		if (!options?.sendFn) {
			webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
		}

		for (const sub of targetSubs) {
			try {
				await sendFn(
					{
						endpoint: sub.endpoint,
						keys: {
							p256dh: sub.p256dh,
							auth: sub.auth
						}
					},
					payload
				);
				sent++;
			} catch (err: any) {
				const statusCode = err?.statusCode;
				if (statusCode === 404 || statusCode === 410) {
					await removePushSubscription(sub.endpoint);
					removed++;
				} else {
					console.error('Error sending Web Push notification:', err);
				}
			}
		}
	}

	await db
		.update(notificationState)
		.set({
			lastNotifiedYear: current.year,
			lastNotifiedMonth: current.month,
			lastNotifiedPayer: current.payer,
			lastNotifiedAmount: current.amount,
			pendingDueAt: null,
			pendingExcludeSubId: null
		})
		.where(eq(notificationState.id, STATE_ID))
		.run();

	return { sent, removed, skipped: false };
}

export async function initNotificationScheduler() {
	if (schedulerInitialized) return;
	schedulerInitialized = true;

	try {
		const state = await db
			.select()
			.from(notificationState)
			.where(eq(notificationState.id, STATE_ID))
			.get();

		if (state?.pendingDueAt != null) {
			const remainingMs = state.pendingDueAt - Date.now();
			scheduleTimer(Math.max(0, remainingMs));
		}
	} catch (err) {
		// Table may not exist yet during migrations
	}
}
