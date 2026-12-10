import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { Suggestion, Movie } from './types';

const DATA_FILE = path.join(process.cwd(), 'data', 'suggestions.json');

interface PersistedData {
  schemaVersion?: number;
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
  return { schemaVersion: 2, cycleStart: null, suggestions: [], locked: false, reminderSentForDeadline: null, pollSent: false };
}

function validate(data: PersistedData): PersistedData {
  if (!data || !Array.isArray(data.suggestions) || typeof data.locked !== 'boolean' ||
      (data.pollSent !== undefined && typeof data.pollSent !== 'boolean')) {
    throw new StorageError('Invalid suggestion storage');
  }
  if (data.schemaVersion !== undefined && data.schemaVersion !== 2) throw new StorageError('Unsupported storage schema');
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
  const keys = new Set<string>();
  const suggestions: [string, Suggestion][] = data.suggestions.map((entry) => {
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
  return { schemaVersion: 2, cycleStart, suggestions, locked: data.locked, reminderSentForDeadline: marker, pollSent: data.pollSent ?? false, pollPending: data.pollPending ?? (data.locked && !data.pollSent), reminderPendingForDeadline: reminderPending };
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
    this.commit({ ...this.state, suggestions, pollSent: false });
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
      pollSent: false, locked: false,
    });
  }

  getSuggestionCount(): number { return this.state.suggestions.length; }
  isLocked(): boolean { return this.state.locked; }
  wasReminderSentFor(deadline: Date): boolean { return this.state.reminderSentForDeadline === deadline.toISOString() || this.state.reminderPendingForDeadline === deadline.toISOString(); }
  markReminderSentFor(deadline: Date): void { this.commit({ ...this.state, reminderSentForDeadline: deadline.toISOString(), reminderPendingForDeadline: null }); }
  beginReminder(deadline: Date): void { this.commit({ ...this.state, reminderPendingForDeadline: deadline.toISOString() }); }
  cancelReminder(): void { this.commit({ ...this.state, reminderPendingForDeadline: null }); }
  requiresPollRecovery(): boolean { return this.state.pollPending === true; }
  beginPoll(): void { this.commit({ ...this.state, locked: true, pollPending: true }); }
  cancelPoll(): void { this.commit({ ...this.state, locked: false, pollPending: false }); }
  lock(): void { this.commit({ ...this.state, locked: true }); }
  wasPollSent(): boolean { return this.state.pollSent; }
  markPollSent(): void { this.commit({ ...this.state, pollSent: true, pollPending: false, locked: true }); }
  unlock(): void { if (this.requiresPollRecovery()) throw new StorageError('Poll outcome uncertain; operator reconciliation required'); this.commit({ ...this.state, locked: false }); }
  reset(): void { if (this.requiresPollRecovery()) throw new StorageError('Poll outcome uncertain; operator reconciliation required'); this.commit({ ...emptyState(), cycleStart: this.getCycleStart() }); }
}

export const store = new SuggestionStore();
