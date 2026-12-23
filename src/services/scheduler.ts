import cron, { ScheduledTask } from 'node-cron';
import { store, SuggestionStore } from '../store';
import { PreSendError, Suggestion, PollProgress, PollReceipt, PollTriggerResult } from '../types';

export interface SchedulerConfig {
  timezone: string;
  deadlineDay: number;
  deadlineHour: number;
}

const POLL_GRACE_MS = 2 * 60 * 60 * 1000;
const REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;

export class Scheduler {
  private config: SchedulerConfig;
  private suggestionStore: SuggestionStore;
  private pollCallback: ((suggestions: Suggestion[], progress: PollProgress) => Promise<PollReceipt>) | null = null;
  private reminderCallback: (() => Promise<void>) | null = null;
  private cronJob: ScheduledTask | null = null;
  private reminderCronJob: ScheduledTask | null = null;
  private resetCronJob: ScheduledTask | null = null;
  private recoveryCallback: (() => Promise<void>) | null = null;
  private recoveryAlertInProgress = false;
  private reminderInProgress = false;
  private pollInProgress = false;
  private resetPending = false;
  private pendingCycle: string | null = null;

  constructor(config: SchedulerConfig, suggestionStore: SuggestionStore = store) {
    this.config = config;
    this.suggestionStore = suggestionStore;
  }

  onPollTime(callback: (suggestions: Suggestion[], progress: PollProgress) => Promise<PollReceipt>): void {
    this.pollCallback = callback;
  }

  onReminderTime(callback: () => Promise<void>): void {
    this.reminderCallback = callback;
  }

  onPollRecoveryNeeded(callback: () => Promise<void>): void { this.recoveryCallback = callback; }

  private async notifyPollRecovery(): Promise<void> {
    if (!this.recoveryCallback || this.recoveryAlertInProgress || this.suggestionStore.wasPollRecoveryAlertSent()) return;
    this.recoveryAlertInProgress = true;
    try {
      await this.recoveryCallback();
      this.suggestionStore.markPollRecoveryAlertSent();
    } catch (error) {
      console.error('Failed to send poll recovery alert; will retry:', error);
    } finally { this.recoveryAlertInProgress = false; }
  }

  async checkReminder(now = new Date()): Promise<void> {
    if (!this.reminderCallback || this.reminderInProgress) return;

    this.reconcileCycleState(now);
    const deadline = this.getNextDeadline(now);
    const timeUntilDeadline = deadline.getTime() - now.getTime();
    if (timeUntilDeadline <= 0 || timeUntilDeadline > REMINDER_WINDOW_MS) {
      return;
    }
    if (this.suggestionStore.getSuggestionCount() > 0) return;
    if (this.suggestionStore.wasReminderSentFor(deadline)) return;

    this.reminderInProgress = true;
    try {
      this.suggestionStore.beginReminder(deadline);
      await this.reminderCallback();
      this.suggestionStore.markReminderSentFor(deadline);
    } catch (error) {
      if (error instanceof PreSendError) this.suggestionStore.cancelReminder();
      throw error;
    } finally {
      this.reminderInProgress = false;
    }
  }

  start(): void {
    const { deadlineDay, deadlineHour, timezone } = this.config;

    const cronExpression = `0 ${deadlineHour} * * ${deadlineDay}`;

    this.cronJob = cron.schedule(
      cronExpression,
      async () => {
        console.log('Poll time triggered by scheduler');
        try {
          await this.checkOverduePoll();
        } catch (error) {
          console.error('Failed to send poll; suggestions retained:', error);
        }
      },
      {
        timezone,
      }
    );

    this.reminderCronJob = cron.schedule(
      '* * * * *',
      async () => {
        try {
          await this.checkOverduePoll();
          await this.checkReminder();
        } catch (error) {
          console.error('Failed to send suggestion reminder:', error);
        }
      },
      {
        timezone,
      }
    );

    const resetCronExpression = '0 0 * * 6';
    this.resetCronJob = cron.schedule(
      resetCronExpression,
      () => {
        try { this.reconcileCycleState(new Date()); }
        catch (error) { console.error('Weekly reconciliation failed:', error); }
      },
      {
        timezone,
      }
    );

    console.log(
      `Scheduler started: Poll at ${deadlineHour}:00 on day ${deadlineDay} (${timezone})`
    );
  }

  async triggerPoll(now = new Date()): Promise<PollTriggerResult> {
    if (this.pollInProgress) return 'in-progress';
    if (this.reconcileCycleState(now)) return 'expired';
    if (this.suggestionStore.requiresPollRecovery()) { await this.notifyPollRecovery(); return 'uncertain'; }
    if (this.suggestionStore.wasPollSent()) return 'already-sent';
    if (!this.pollCallback) return 'not-due';
    this.pollInProgress = true;
    let started = false;
    try {
      this.suggestionStore.beginPoll();
      started = true;
      const attempt = this.suggestionStore.getPollAttempt()!;
      const receipt = await this.pollCallback(attempt.suggestions, (step, id) => this.suggestionStore.recordPollMessage(step, id));
      this.suggestionStore.completePoll(receipt);
      return 'sent';
    } catch (error) {
      if (!started) throw error;
      const attempt = this.suggestionStore.getPollAttempt();
      if (error instanceof PreSendError && !attempt?.introMessageId && !attempt?.pollMessageId) {
        this.suggestionStore.cancelPoll();
        throw error;
      }
      try { this.suggestionStore.markPollUncertain(); }
      catch { /* The persisted sending intent still blocks retry after a failed outcome write. */ }
      console.error('Poll outcome uncertain; operator reconciliation required');
      await this.notifyPollRecovery();
      return 'uncertain';
    } finally {
      this.pollInProgress = false;
      if (this.pendingCycle) {
        const cycle = this.pendingCycle;
        this.pendingCycle = null;
        this.suggestionStore.rolloverCycle(cycle);
      }
      if (this.resetPending) {
        this.resetPending = false;
        this.reset();
      }
    }
  }

  async checkOverduePoll(now = new Date()): Promise<PollTriggerResult> {
    if (this.pollInProgress) return 'in-progress';
    if (this.reconcileCycleState(now)) return 'expired';
    if (this.suggestionStore.requiresPollRecovery()) { await this.notifyPollRecovery(); return 'uncertain'; }
    if (this.suggestionStore.wasPollSent()) return 'already-sent';
    const attempt = this.suggestionStore.getPollAttempt();
    if (!attempt || now.getTime() < Date.parse(attempt.deadline)) return 'not-due';
    return this.triggerPoll(now);
  }

  reset(): void {
    if (this.pollInProgress) {
      this.resetPending = true;
      console.warn('Weekly reset deferred: poll send in progress');
      return;
    }
    if (this.suggestionStore.requiresPollRecovery()) {
      console.warn('Weekly reset skipped: poll outcome uncertain; operator reconciliation required');
      return;
    }
    if (this.suggestionStore.getSuggestionCount() > 0 && !this.suggestionStore.wasPollSent()) {
      this.suggestionStore.unlock();
      console.warn('Weekly reset skipped: unsent suggestions retained for the next poll');
      return;
    }
    this.suggestionStore.reset();
    console.log('Suggestions reset for new week');
  }

  stop(): void {
    for (const job of [this.cronJob, this.reminderCronJob, this.resetCronJob]) {
      job?.stop();
    }
  }

  async reconcileCycle(now = new Date()): Promise<void> {
    this.reconcileCycleState(now);
  }

  private reconcileCycleState(now: Date): boolean {
    const calendar = this.localCalendar(now);
    calendar.setUTCDate(calendar.getUTCDate() - (calendar.getUTCDay() + 1) % 7);
    const cycle = calendar.toISOString().slice(0, 10);
    if (this.pollInProgress) { this.pendingCycle = cycle; return false; }
    const storedCycle = this.suggestionStore.getCycleStart() ?? cycle;
    const deadlineCalendar = new Date(`${storedCycle}T00:00:00Z`);
    deadlineCalendar.setUTCDate(deadlineCalendar.getUTCDate() + (this.config.deadlineDay - 6 + 7) % 7);
    deadlineCalendar.setUTCHours(this.config.deadlineHour);
    this.suggestionStore.ensurePollAttempt(this.calendarInstant(deadlineCalendar) ?? this.getNextDeadline(now));
    const attempt = this.suggestionStore.getPollAttempt();
    const expired = attempt?.state === 'pending' && now.getTime() >= Date.parse(attempt.deadline) + POLL_GRACE_MS;
    if (expired) {
      this.suggestionStore.expirePollAttempt(this.getNextDeadline(now));
    }
    this.suggestionStore.rolloverCycle(cycle);
    this.suggestionStore.ensurePollAttempt(this.getNextDeadline(now));
    return expired;
  }

  private localCalendar(now: Date): Date {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: this.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now);
    const part = (name: string) => Number(parts.find(p => p.type === name)?.value);
    return new Date(Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute')));
  }

  private calendarInstant(calendar: Date): Date | null {
    const target = calendar.getTime();
    // Sample both sides of a transition, validate candidates, and choose the first fold.
    const offsets = new Set([-36, 0, 36].map(hours => {
      const sample = target + hours * 60 * 60 * 1000;
      return this.localCalendar(new Date(sample)).getTime() - sample;
    }));
    const candidates = [...offsets].map(offset => target - offset)
      .filter(instant => this.localCalendar(new Date(instant)).getTime() === target);
    return candidates.length ? new Date(Math.min(...candidates)) : null;
  }

  getNextDeadline(now = new Date()): Date {
    const { deadlineDay, deadlineHour } = this.config;
    const target = this.localCalendar(now);
    target.setUTCDate(target.getUTCDate() + (deadlineDay - target.getUTCDay() + 7) % 7);
    target.setUTCHours(deadlineHour, 0, 0, 0);
    for (let week = 0; week < 3; week++) {
      const instant = this.calendarInstant(target);
      if (instant && instant.getTime() >= now.getTime()) return instant;
      // A nonexistent local hour has no cron occurrence that week.
      target.setUTCDate(target.getUTCDate() + 7);
    }
    throw new Error('Cannot resolve configured deadline');
  }

  getTimeUntilDeadline(): string {
    const now = new Date();
    const deadline = this.getNextDeadline();

    const diffMs = deadline.getTime() - now.getTime();
    if (diffMs <= 0) {
      return 'Poll time!';
    }

    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    const diffHours = Math.floor(
      (diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)
    );
    const diffMinutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));

    const parts: string[] = [];
    if (diffDays > 0) parts.push(`${diffDays}d`);
    if (diffHours > 0) parts.push(`${diffHours}h`);
    if (diffMinutes > 0) parts.push(`${diffMinutes}m`);

    return parts.join(' ') || 'Less than a minute';
  }

  getDeadlineString(now = new Date()): string {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: this.config.timezone, weekday: 'long', hour: '2-digit', minute: '2-digit',
      hourCycle: 'h23', timeZoneName: 'short',
    }).format(this.getNextDeadline(now));
  }
}

let scheduler: Scheduler | null = null;

export function initScheduler(config: SchedulerConfig): Scheduler {
  scheduler = new Scheduler(config);
  return scheduler;
}

export function getScheduler(): Scheduler {
  if (!scheduler) {
    throw new Error('Scheduler not initialized');
  }
  return scheduler;
}
