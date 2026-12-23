import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { sqlite, db } from './db';
import { notificationState, pushSubscriptions } from './db/schema';
import { setMonthlyIncome, addExpense, updateExpenseAmount } from './db/queries';
import {
	getOrCreateVapidKeys,
	upsertPushSubscription,
	removePushSubscription,
	scheduleSettlementNotification,
	flushPendingNotification,
	resetNotificationTimerForTests,
	getDebounceMinutes
} from './notifications';

function currentYearMonth() {
	const now = new Date();
	const year = now.getFullYear();
	const month = now.getMonth() + 1;
	const validFrom = `${year}-${String(month).padStart(2, '0')}-01`;
	return { year, month, validFrom };
}

describe('Web Push Notification Service', () => {
	const originalDebounce = process.env.NOTIFICATION_DEBOUNCE_MINUTES;

	beforeEach(() => {
		resetNotificationTimerForTests();
		sqlite.exec('DELETE FROM expense_amounts');
		sqlite.exec('DELETE FROM expenses');
		sqlite.exec('DELETE FROM accounts');
		sqlite.exec('DELETE FROM incomes');
		sqlite.exec('DELETE FROM push_subscriptions');
		sqlite.exec('DELETE FROM notification_state');
		process.env.NOTIFICATION_DEBOUNCE_MINUTES = '15';
	});

	afterEach(() => {
		resetNotificationTimerForTests();
		if (originalDebounce === undefined) {
			delete process.env.NOTIFICATION_DEBOUNCE_MINUTES;
		} else {
			process.env.NOTIFICATION_DEBOUNCE_MINUTES = originalDebounce;
		}
		vi.restoreAllMocks();
	});

	it('should default debounce minutes to 15 and respect env override', () => {
		delete process.env.NOTIFICATION_DEBOUNCE_MINUTES;
		expect(getDebounceMinutes()).toBe(15);

		process.env.NOTIFICATION_DEBOUNCE_MINUTES = '5';
		expect(getDebounceMinutes()).toBe(5);

		process.env.NOTIFICATION_DEBOUNCE_MINUTES = 'invalid';
		expect(getDebounceMinutes()).toBe(15);
	});

	it('should generate and persist VAPID keys automatically', async () => {
		const keys1 = await getOrCreateVapidKeys();
		expect(keys1.publicKey).toBeTruthy();
		expect(keys1.privateKey).toBeTruthy();

		const keys2 = await getOrCreateVapidKeys();
		expect(keys2.publicKey).toBe(keys1.publicKey);
		expect(keys2.privateKey).toBe(keys1.privateKey);
	});

	it('should debounce multiple edits into a single notification to the other device', async () => {
		const { year, month, validFrom } = currentYearMonth();

		const subAId = await upsertPushSubscription({
			endpoint: 'https://push.example/device-1',
			keys: { p256dh: 'ka', auth: 'aa' }
		});
		await upsertPushSubscription({
			endpoint: 'https://push.example/device-2',
			keys: { p256dh: 'kb', auth: 'ab' }
		});

		// Device 1 makes several changes in a row
		await setMonthlyIncome(year, month, 4000, 2000);
		const res1 = await scheduleSettlementNotification(subAId);
		expect(res1.scheduled).toBe(true);
		expect(res1.excludeSubId).toBe(subAId);

		const expId = await addExpense('Rent', 'A', 1, 'dynamic', null, null, 900, validFrom);
		const res2 = await scheduleSettlementNotification(subAId);
		expect(res2.scheduled).toBe(true);
		expect(res2.excludeSubId).toBe(subAId);

		await updateExpenseAmount(expId, 1200, validFrom);
		const res3 = await scheduleSettlementNotification(subAId);
		expect(res3.scheduled).toBe(true);
		expect(res3.excludeSubId).toBe(subAId);

		const sendFn = vi.fn().mockResolvedValue({ statusCode: 201 });
		const flushRes = await flushPendingNotification({ force: true, sendFn });

		expect(flushRes.skipped).toBe(false);
		expect(flushRes.sent).toBe(1);
		expect(sendFn).toHaveBeenCalledTimes(1);
		// Should only notify Device 2 (not the editing device)
		expect(sendFn.mock.calls[0][0].endpoint).toBe('https://push.example/device-2');
	});

	it('should cancel pending notification if amount is reverted back to last notified', async () => {
		const { year, month, validFrom } = currentYearMonth();

		const subAId = await upsertPushSubscription({
			endpoint: 'https://push.example/device-1',
			keys: { p256dh: 'ka', auth: 'aa' }
		});
		await upsertPushSubscription({
			endpoint: 'https://push.example/device-2',
			keys: { p256dh: 'kb', auth: 'ab' }
		});

		// Establish baseline notified state
		await setMonthlyIncome(year, month, 5000, 5000);
		const expId = await addExpense('Internet', 'A', 1, 'static', 0.5, null, 400, validFrom);
		await scheduleSettlementNotification(subAId);
		const sendFn = vi.fn().mockResolvedValue({ statusCode: 201 });
		await flushPendingNotification({ force: true, sendFn });
		expect(sendFn).toHaveBeenCalledTimes(1);

		// Change expense to 600 -> schedules notification
		await updateExpenseAmount(expId, 600, validFrom);
		const sched = await scheduleSettlementNotification(subAId);
		expect(sched.scheduled).toBe(true);

		// Revert back to 400 before timer fires -> cancels pending notification
		await updateExpenseAmount(expId, 400, validFrom);
		const reverted = await scheduleSettlementNotification(subAId);
		expect(reverted.scheduled).toBe(false);
		expect(reverted.cancelled).toBe(true);

		const state = await db.select().from(notificationState).get();
		expect(state?.pendingDueAt).toBeNull();
	});

	it('should notify all devices when two different devices edit during the same debounce window', async () => {
		const { year, month, validFrom } = currentYearMonth();

		const subAId = await upsertPushSubscription({
			endpoint: 'https://push.example/device-1',
			keys: { p256dh: 'ka', auth: 'aa' }
		});
		const subBId = await upsertPushSubscription({
			endpoint: 'https://push.example/device-2',
			keys: { p256dh: 'kb', auth: 'ab' }
		});

		await setMonthlyIncome(year, month, 5000, 5000);
		await scheduleSettlementNotification(subAId);

		await addExpense('Groceries', 'B', 0, 'static', 0.5, null, 200, validFrom);
		const res2 = await scheduleSettlementNotification(subBId);
		expect(res2.excludeSubId).toBeNull();

		const sendFn = vi.fn().mockResolvedValue({ statusCode: 201 });
		const flushRes = await flushPendingNotification({ force: true, sendFn });

		expect(flushRes.sent).toBe(2);
		expect(sendFn).toHaveBeenCalledTimes(2);
	});

	it('should ignore changes that only affect a different month', async () => {
		const { year, month, validFrom } = currentYearMonth();

		// Establish current month baseline
		await setMonthlyIncome(year, month, 5000, 5000);
		await addExpense('Internet', 'A', 1, 'static', 0.5, null, 400, validFrom);
		await scheduleSettlementNotification(null);
		const sendFn = vi.fn().mockResolvedValue({ statusCode: 201 });
		await flushPendingNotification({ force: true, sendFn });

		// Change a future month's income
		const nextMonth = month === 12 ? 1 : month + 1;
		const nextYear = month === 12 ? year + 1 : year;
		await setMonthlyIncome(nextYear, nextMonth, 9000, 1000);
		const res = await scheduleSettlementNotification(null);
		expect(res.scheduled).toBe(false);
	});

	it('should remove expired subscriptions returning 410 Gone', async () => {
		const { year, month, validFrom } = currentYearMonth();

		await upsertPushSubscription({
			endpoint: 'https://push.example/expired',
			keys: { p256dh: 'ke', auth: 'ae' }
		});

		await setMonthlyIncome(year, month, 5000, 5000);
		await addExpense('Groceries', 'A', 0, 'static', 0.5, null, 300, validFrom);
		await scheduleSettlementNotification(null);

		const sendFn = vi.fn().mockRejectedValue({ statusCode: 410 });
		const res = await flushPendingNotification({ force: true, sendFn });

		expect(res.sent).toBe(0);
		expect(res.removed).toBe(1);

		const remaining = await db.select().from(pushSubscriptions).all();
		expect(remaining.length).toBe(0);

		// Remove helper sanity check
		await removePushSubscription('https://push.example/non-existent');
	});
});
