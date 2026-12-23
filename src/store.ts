import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { Suggestion, Movie, PollAttempt, PollReceipt } from './types';

const DATA_FILE = path.join(process.cwd(), 'data', 'suggestions.json');

interface PersistedData {
  schemaVersion?: number;
  pollAttempt?: PollAttempt | null;
  pollRecoveryAlertSent?: boolean;
  cycleStart?: string | null;
  suggestions: [string, Suggestion][];
  locked: boolean;
  reminderSentForDeadline: string | null;
  pollSent: boolean;
  pollPending?: boolean;
  reminderPendingForDeadline?: string | null;
}

export class StorageError extends Error {}
export class PersistenceUncertainError extends StorageError {}

function emptyState(): PersistedData {
  return { schemaVersion: 3, cycleStart: null, suggestions: [], locked: false, reminderSentForDeadline: null, pollSent: false };
}

function validateSuggestions(entries: [string, Suggestion][]): [string, Suggestion][] {
  const keys = new Set<string>();
  const suggestions: [string, Suggestion][] = entries.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2) throw new StorageError('Invalid suggestion entry');
    const [key, suggestion] = entry;
    if (typeof key !== 'string' || !key || keys.has(key) || !suggestion ||
        suggestion.suggestedByJid !== key || typeof suggestion.suggestedBy !== 'string' ||
        !(typeof suggestion.timestamp === 'string' || suggestion.timestamp instanceof Date)) throw new StorageError('Invalid suggestion');
    keys.add(key);
    const timestamp = new Date(suggestion.timestamp);
    const movie = suggestion.movie;
    if (!Number.isFinite(timestamp.getTime()) || !movie ||
        !Number.isSafeInteger(movie.id) || movie.id <= 0 ||
        typeof movie.title !== 'string' || !movie.title ||
        !Number.isInteger(movie.year) || movie.year < 0 ||
        !Number.isFinite(movie.rating) || movie.rating < 0 || movie.rating > 10 ||
        (movie.overview !== undefined && typeof movie.overview !== 'string') ||
        ['posterUrl', 'imdbId', 'imdbUrl'].some((field) => {
          const value = movie[field as keyof Movie];
          return value !== undefined && value !== null && typeof value !== 'string';
        })) throw new StorageError('Invalid stored movie or timestamp');
    return [key, { ...suggestion, timestamp, movie: {
      ...movie, overview: movie.overview ?? '', posterUrl: movie.posterUrl ?? null,
      imdbId: movie.imdbId ?? null, imdbUrl: movie.imdbUrl ?? null,
    } }];
  });
  return suggestions;
}

function validate(data: PersistedData): PersistedData {
  if (!data || !Array.isArray(data.suggestions) || typeof data.locked !== 'boolean' ||
      (data.pollSent !== undefined && typeof data.pollSent !== 'boolean')) {
    throw new StorageError('Invalid suggestion storage');
  }
  if (data.schemaVersion !== undefined && data.schemaVersion !== 2 && data.schemaVersion !== 3) throw new StorageError('Unsupported storage schema');
  const cycleStart = data.cycleStart ?? null;
  if (cycleStart !== null && (typeof cycleStart !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(cycleStart) || !Number.isFinite(Date.parse(cycleStart)) || new Date(cycleStart).toISOString().slice(0, 10) !== cycleStart || new Date(cycleStart).getUTCDay() !== 6)) throw new StorageError('Invalid cycle start');
  const marker = data.reminderSentForDeadline ?? null;
  if (marker !== null && (typeof marker !== 'string' || !Number.isFinite(Date.parse(marker)))) {
    throw new StorageError('Invalid reminder deadline');
  }
  if (data.pollSent && !data.locked) throw new StorageError('Delivered poll must remain locked until rollover');
  if (data.pollPending !== undefined && typeof data.pollPending !== 'boolean') throw new StorageError('Invalid poll intent');
  const reminderPending = data.reminderPendingForDeadline ?? null;
  if (reminderPending !== null && (typeof reminderPending !== 'string' || !Number.isFinite(Date.parse(reminderPending)))) throw new StorageError('Invalid reminder intent');
  if (data.pollPending && (!data.locked || data.pollSent)) throw new StorageError('Inconsistent poll outcome');
  const suggestions = validateSuggestions(data.suggestions);
  if (data.pollAttempt !== undefined && data.pollAttempt !== null &&
      (typeof data.pollAttempt !== 'object' || Array.isArray(data.pollAttempt))) throw new StorageError('Invalid poll attempt type');
  let pollAttempt = data.pollAttempt ?? null;
  if (pollAttempt) {
    if (!['pending', 'sending', 'sent', 'uncertain'].includes(pollAttempt.state) ||
        typeof pollAttempt.deadline !== 'string' || !Number.isFinite(Date.parse(pollAttempt.deadline)) ||
        !Array.isArray(pollAttempt.suggestions) ||
        [pollAttempt.introMessageId, pollAttempt.pollMessageId].some(id => id !== null && (typeof id !== 'string' || !id)) ||
        (pollAttempt.state === 'pending' && (pollAttempt.introMessageId || pollAttempt.pollMessageId)) ||
        (pollAttempt.state === 'sent' && (!pollAttempt.introMessageId || (pollAttempt.suggestions.length > 0 && !pollAttempt.pollMessageId))) ||
        (pollAttempt.state === 'sent') !== data.pollSent ||
        (['sending', 'uncertain'].includes(pollAttempt.state) !== !!data.pollPending)) throw new StorageError('Invalid poll attempt');
    const snapshot = validateSuggestions(pollAttempt.suggestions.map(suggestion => [suggestion?.suggestedByJid, suggestion]));
    pollAttempt = { ...pollAttempt, suggestions: snapshot.map(([, suggestion]) => suggestion) };
  }
  if (data.pollRecoveryAlertSent !== undefined && typeof data.pollRecoveryAlertSent !== 'boolean') throw new StorageError('Invalid poll alert marker');
  return { schemaVersion: 3, pollAttempt, pollRecoveryAlertSent: data.pollRecoveryAlertSent ?? false, cycleStart, suggestions, locked: data.locked, reminderSentForDeadline: marker, pollSent: data.pollSent ?? false, pollPending: data.pollPending ?? (data.locked && !data.pollSent), reminderPendingForDeadline: reminderPending };
}

export class SuggestionStore {
  private state = emptyState();
  private unavailable = false;

  constructor(private dataFile: string = DATA_FILE) {}

  load(): void {
    try {
      let raw: string;
      try { raw = fs.readFileSync(this.dataFile, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        this.state = emptyState();
        this.unavailable = false;
        return;
      }
      this.state = validate(JSON.parse(raw));
      if (this.state.pollAttempt?.state === 'sending') this.state.pollAttempt.state = 'uncertain';
      this.unavailable = false;
    } catch (error) {
      this.unavailable = true;
      throw new StorageError('Suggestion storage unavailable; recover the original file before restarting', { cause: error });
    }
  }

  private commit(candidate: PersistedData): void {
    if (this.unavailable) throw new StorageError('Suggestion storage unavailable; recovery required');
    let temporary: string | undefined;
    let fd: number | undefined;
    let replaced = false;
    let created = false;
    try {
      const serialized = JSON.stringify(candidate, null, 2);
      const validated = validate(JSON.parse(serialized));
      const directory = path.dirname(this.dataFile);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      temporary = path.join(directory, `.${path.basename(this.dataFile)}.${randomUUID()}.tmp`);
      fd = fs.openSync(temporary, 'wx', 0o600);
      created = true;
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, this.dataFile);
      replaced = true;
      this.state = validated;
      const directoryFd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    } catch (error) {
      if (replaced) this.unavailable = true;
      const ErrorType = replaced ? PersistenceUncertainError : StorageError;
      throw new ErrorType(replaced
        ? 'Persistence uncertain after replacement; recovery required'
        : `Failed to persist suggestions: ${error instanceof Error ? error.message : 'storage error'}`, { cause: error });
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* Preserve original failure. */ } }
      if (temporary && created && !replaced) { try { fs.unlinkSync(temporary); } catch { /* Never touch another attempt's file. */ } }
    }
  }

  addSuggestion(movie: Movie, suggestedByJid: string, suggestedByName: string, aliases: string[] = []): void {
    if (this.state.locked) throw new Error('Suggestions are locked until the next cycle');
    const suggestions = this.state.suggestions.filter(([key]) => key !== suggestedByJid && !aliases.includes(key));
    suggestions.push([suggestedByJid, { movie, suggestedBy: suggestedByName, suggestedByJid, timestamp: new Date() }]);
    const pollAttempt = this.state.pollAttempt?.state === 'pending'
      ? { ...this.state.pollAttempt, suggestions: suggestions.map(([, suggestion]) => suggestion) }
      : this.state.pollAttempt;
    this.commit({ ...this.state, suggestions, pollSent: false, pollAttempt });
  }

  getSuggestion(userJid: string): Suggestion | undefined {
    return structuredClone(this.state.suggestions.find(([key]) => key === userJid)?.[1]);
  }

  getAllSuggestions(): Suggestion[] {
    return structuredClone(this.state.suggestions.map(([, suggestion]) => suggestion))
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  }

  getCycleStart(): string | null { return this.state.cycleStart ?? null; }
  rolloverCycle(cycleStart: string): void {
    if (this.getCycleStart() === cycleStart) return;
    if (this.getCycleStart() && cycleStart < this.getCycleStart()!) throw new StorageError('Clock moved before stored cycle; operator reconciliation required');
    if (!this.getCycleStart() && this.state.pollSent) throw new StorageError('Undated delivered poll requires operator reconciliation');
    if (this.requiresPollRecovery()) return;
    this.commit({ ...this.state, cycleStart,
      suggestions: this.state.pollSent ? [] : this.state.suggestions,
      pollSent: false, locked: false, pollAttempt: this.state.pollAttempt?.state === 'sent' ? null : this.state.pollAttempt,
    });
  }

  getSuggestionCount(): number { return this.state.suggestions.length; }
  isLocked(): boolean { return this.state.locked; }
  wasReminderSentFor(deadline: Date): boolean { return this.state.reminderSentForDeadline === deadline.toISOString() || this.state.reminderPendingForDeadline === deadline.toISOString(); }
  markReminderSentFor(deadline: Date): void { this.commit({ ...this.state, reminderSentForDeadline: deadline.toISOString(), reminderPendingForDeadline: null }); }
  beginReminder(deadline: Date): void { this.commit({ ...this.state, reminderPendingForDeadline: deadline.toISOString() }); }
  cancelReminder(): void { this.commit({ ...this.state, reminderPendingForDeadline: null }); }
  requiresPollRecovery(): boolean { return this.state.pollPending === true; }
  getPollAttempt(): PollAttempt | null { return structuredClone(this.state.pollAttempt ?? null); }
  private newPollAttempt(deadline: Date, suggestions = this.getAllSuggestions()): PollAttempt {
    return { deadline: deadline.toISOString(), state: 'pending', suggestions, introMessageId: null, pollMessageId: null };
  }
  ensurePollAttempt(deadline: Date): void {
    if (this.state.pollAttempt || this.state.pollSent || this.requiresPollRecovery()) return;
    this.commit({ ...this.state, pollAttempt: this.newPollAttempt(deadline), pollRecoveryAlertSent: false });
  }
  expirePollAttempt(nextDeadline: Date): void {
    if (this.state.pollAttempt?.state !== 'pending' || this.requiresPollRecovery()) throw new StorageError('Cannot discard an uncertain poll');
    this.commit({ ...this.state, suggestions: [], locked: false, pollSent: false, pollPending: false,
      pollAttempt: this.newPollAttempt(nextDeadline, []), pollRecoveryAlertSent: false });
  }
  beginPoll(): void {
    this.commit({ ...this.state, locked: true, pollPending: true,
      pollAttempt: this.state.pollAttempt ? { ...this.state.pollAttempt, state: 'sending' } : null });
  }
  cancelPoll(): void {
    if (this.state.pollAttempt?.introMessageId || this.state.pollAttempt?.pollMessageId) throw new StorageError('Partial poll requires reconciliation');
    this.commit({ ...this.state, locked: false, pollPending: false,
      pollAttempt: this.state.pollAttempt ? { ...this.state.pollAttempt, state: 'pending' } : null });
  }
  recordPollMessage(step: 'intro' | 'poll', messageId: string): void {
    const attempt = this.state.pollAttempt;
    if (!attempt || attempt.state !== 'sending' || !messageId) throw new StorageError('No active poll attempt');
    this.commit({ ...this.state, pollAttempt: { ...attempt, [step === 'intro' ? 'introMessageId' : 'pollMessageId']: messageId } });
  }
  completePoll(receipt: PollReceipt): void {
    const attempt = this.state.pollAttempt;
    if (!attempt || !receipt?.introMessageId || (attempt.suggestions.length > 0 && !receipt.pollMessageId)) throw new StorageError('Poll completion missing message IDs');
    this.commit({ ...this.state, locked: true, pollPending: false, pollSent: true,
      pollAttempt: { ...attempt, ...receipt, pollMessageId: receipt.pollMessageId ?? null, state: 'sent' } });
  }
  markPollUncertain(): void {
    this.commit({ ...this.state, locked: true, pollPending: true,
      pollAttempt: this.state.pollAttempt ? { ...this.state.pollAttempt, state: 'uncertain' } : null });
  }
  wasPollRecoveryAlertSent(): boolean { return this.state.pollRecoveryAlertSent === true; }
  markPollRecoveryAlertSent(): void { this.commit({ ...this.state, pollRecoveryAlertSent: true }); }
  lock(): void { this.commit({ ...this.state, locked: true }); }
  wasPollSent(): boolean { return this.state.pollSent; }
  markPollSent(): void { this.commit({ ...this.state, pollSent: true, pollPending: false, locked: true, pollAttempt: this.state.pollAttempt ? { ...this.state.pollAttempt, state: 'sent' } : null }); }
  unlock(): void { if (this.requiresPollRecovery()) throw new StorageError('Poll outcome uncertain; operator reconciliation required'); this.commit({ ...this.state, locked: false }); }
  reset(): void { if (this.requiresPollRecovery()) throw new StorageError('Poll outcome uncertain; operator reconciliation required'); this.commit({ ...emptyState(), cycleStart: this.getCycleStart() }); }
}

export const store = new SuggestionStore();
