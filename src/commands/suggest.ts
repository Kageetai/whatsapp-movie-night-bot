import { CommandResponse } from '../types';
import { getScheduler } from '../services/scheduler';
import { getTMDB } from '../services/tmdb';
import { store, StorageError, PersistenceUncertainError } from '../store';

function lockedResponse(): CommandResponse {
  return { text: store.requiresPollRecovery()
    ? 'Poll delivery is uncertain. Suggestions are retained and locked pending operator reconciliation.'
    : 'Suggestions are currently locked. They will reopen Saturday at midnight.' };
}

export async function suggestCommand(
  args: string,
  senderJid: string,
  senderName: string,
  senderAliases: string[] = []
): Promise<CommandResponse> {
  const movieTitle = args.trim();

  if (!movieTitle) {
    return {
      text: 'Please provide a movie title. Example: /suggest Inception',
    };
  }

  try {
    await getScheduler().reconcileCycle();
    if (store.isLocked()) return lockedResponse();

    const tmdb = getTMDB();
    const movie = await tmdb.searchMovie(movieTitle);

    if (!movie) {
      return {
        text: `Could not find a movie matching "${movieTitle}". Try a different search term.`,
      };
    }

    await getScheduler().reconcileCycle();
    const existingSuggestion = [senderJid, ...senderAliases].map(jid => store.getSuggestion(jid)).find(Boolean);
    store.addSuggestion(movie, senderJid, senderName, senderAliases);

    let response = `*${movie.title}* (${movie.year}) ⭐ ${movie.rating}
${movie.overview}

✅ Added to this week's suggestions!`;

    if (existingSuggestion) {
      response += `\n(Replaced: ${existingSuggestion.movie.title})`;
    }

    if (movie.imdbUrl) {
      response += `\n\n${movie.imdbUrl}`;
    }

    return {
      text: response,
      imageUrl: movie.posterUrl || undefined,
    };
  } catch (error) {
    if (error instanceof PersistenceUncertainError) {
      return { text: 'Your suggestion may have been saved, but storage durability is uncertain. Operator recovery is required.' };
    }
    if (error instanceof StorageError) {
      console.error('Suggestion storage failed');
      return { text: 'Your suggestion could not be saved. Storage needs attention; please try again later.' };
    }
    if (error instanceof Error && error.message.includes('locked')) {
      return lockedResponse();
    }
    console.error('Suggest command error:', error);
    return {
      text: 'Sorry, there was an error searching for that movie. Please try again.',
    };
  }
}
