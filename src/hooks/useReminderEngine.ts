import { useEffect } from 'react';
import { useStore } from '@/app/store';
import { minuteStore } from '@/services/ticker';
import { remindersStore, activeRemindersStore } from '@/app/stores';
import { findDueReminders, REMINDER_AUTO_DISMISS_MS } from '@/reminders/reminderLogic';
import { markReminderTriggered } from '@/services/dataService';

/**
 * Runs once per minute (shared ticker) and whenever data changes: fires due reminders exactly once
 * per occurrence and auto-dismisses overlays that were left on screen too long.
 */
export function useReminderEngine(): void {
  const tick = useStore(minuteStore);
  useEffect(() => {
    const now = new Date();
    const due = findDueReminders(remindersStore.get(), now);
    for (const d of due) {
      void markReminderTriggered(d.reminder.id, d.occurrenceAt);
      activeRemindersStore.set((list) =>
        list.some((a) => a.reminder.id === d.reminder.id && a.occurrenceAt === d.occurrenceAt)
          ? list
          : [...list, { reminder: d.reminder, occurrenceAt: d.occurrenceAt, shownAt: now.getTime() }],
      );
    }
    const current = activeRemindersStore.get();
    const kept = current.filter((a) => now.getTime() - a.shownAt < REMINDER_AUTO_DISMISS_MS);
    if (kept.length !== current.length) activeRemindersStore.set(kept);
  }, [tick]);
}

export function dismissActiveReminder(id: string, occurrenceAt: number): void {
  activeRemindersStore.set((list) => list.filter((a) => !(a.reminder.id === id && a.occurrenceAt === occurrenceAt)));
}
