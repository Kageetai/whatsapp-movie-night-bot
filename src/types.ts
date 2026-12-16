export interface Movie {
  id: number;
  title: string;
  year: number;
  rating: number;
  overview: string;
  posterUrl: string | null;
  imdbId: string | null;
  imdbUrl: string | null;
}

export interface Suggestion {
  movie: Movie;
  suggestedBy: string;
  suggestedByJid: string;
  timestamp: Date;
}

export interface PollReceipt {
  introMessageId: string;
  pollMessageId?: string;
}

export interface PollAttempt {
  deadline: string;
  state: 'pending' | 'sending' | 'sent' | 'uncertain';
  suggestions: Suggestion[];
  introMessageId: string | null;
  pollMessageId: string | null;
}

export type PollProgress = (step: 'intro' | 'poll', messageId: string) => void;
export type PollTriggerResult = 'sent' | 'already-sent' | 'not-due' | 'expired' | 'in-progress' | 'uncertain';

// A rejection before any WhatsApp send is safe to retry.
export class PreSendError extends Error {}

export interface Config {
  tmdbApiKey: string;
  groupJid: string;
  alertEmailTo?: string;
  deadlineTimezone: string;
  deadlineDay: number;
  deadlineHour: number;
  port: number;
}

export interface TMDBSearchResult {
  id: number;
  title: string;
  release_date: string;
  vote_average: number;
  overview: string;
  poster_path: string | null;
}

export interface TMDBMovieDetails {
  id: number;
  title: string;
  release_date: string;
  vote_average: number;
  overview: string;
  poster_path: string | null;
  imdb_id: string | null;
}

export type CommandHandler = (
  args: string,
  senderJid: string,
  senderName: string
) => Promise<CommandResponse>;

export interface CommandResponse {
  text: string;
  imageUrl?: string;
}
