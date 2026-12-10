import { CommandResponse } from '../types';
import { getScheduler } from '../services/scheduler';
import { getTMDB } from '../services/tmdb';
import { store, StorageError } from '../store';

export async function suggestCommand(
  args: string,
  senderJid: string,
  senderName: string
): Promise<CommandResponse> {
  const movieTitle = args.trim();

  if (!movieTitle) {
    return {
      text: 'Please provide a movie title. Example: /suggest Inception',
    };
  }

  try {
    await getScheduler().reconcileCycle();
  if (store.isLocked()) {
    return {
      text: 'Suggestions are currently locked. They will reopen Saturday at midnight.',
    };
  }

    const tmdb = getTMDB();
    const movie = await tmdb.searchMovie(movieTitle);

    if (!movie) {
      return {
        text: `Could not find a movie matching "${movieTitle}". Try a different search term.`,
      };
    }

    await getScheduler().reconcileCycle();
    const existingSuggestion = store.getSuggestion(senderJid);
    store.addSuggestion(movie, senderJid, senderName);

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
    if (error instanceof StorageError) {
      console.error('Suggestion storage failed');
      return { text: 'Your suggestion could not be saved. Storage needs attention; please try again later.' };
    }
    if (error instanceof Error && error.message.includes('locked')) {
      return {
        text: 'Suggestions are currently locked. They will reopen Saturday at midnight.',
      };
    }
    console.error('Suggest command error:', error);
    return {
      text: 'Sorry, there was an error searching for that movie. Please try again.',
    };
  }
}
