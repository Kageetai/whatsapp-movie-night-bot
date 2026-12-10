import axios from 'axios';
import { Movie, TMDBSearchResult, TMDBMovieDetails } from '../types';

const REQUEST_TIMEOUT_MS = 10000;

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_BASE_URL = 'https://image.tmdb.org/t/p/w500';

export class TMDBService {
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  async searchMovie(query: string): Promise<Movie | null> {
    try {
      const searchResponse = await axios.get<{ results: TMDBSearchResult[] }>(
        `${TMDB_BASE_URL}/search/movie`,
        {
          timeout: REQUEST_TIMEOUT_MS,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          params: {
            api_key: this.apiKey,
            query,
            include_adult: false,
            language: 'en-US',
          },
        }
      );

      const results = searchResponse.data.results;
      if (!Array.isArray(results) || results.some(result => !result || !Number.isSafeInteger(result.id) || result.id <= 0)) {
        throw new Error('Invalid search response');
      }
      if (results.length === 0) {
        return null;
      }

      const bestMatch = results[0];
      const details = await this.getMovieDetails(bestMatch.id);

      return details;
    } catch (error) {
      const safe = error as { code?: string; response?: { status?: number } };
      console.error('TMDB search failed', { code: safe?.code?.slice(0, 40), status: safe?.response?.status });
      throw new Error('Failed to search for movie');
    }
  }

  private async getMovieDetails(movieId: number): Promise<Movie> {
    const response = await axios.get<TMDBMovieDetails>(
      `${TMDB_BASE_URL}/movie/${movieId}`,
      {
        timeout: REQUEST_TIMEOUT_MS,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        params: {
          api_key: this.apiKey,
          language: 'en-US',
        },
      }
    );

    const movie = response.data;
    if (!movie || !Number.isSafeInteger(movie.id) || movie.id !== movieId ||
        typeof movie.title !== 'string' || !movie.title ||
        typeof movie.release_date !== 'string' ||
        (movie.release_date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(movie.release_date)) ||
        !Number.isFinite(movie.vote_average) || movie.vote_average < 0 || movie.vote_average > 10 ||
        typeof movie.overview !== 'string' ||
        (movie.poster_path !== null && typeof movie.poster_path !== 'string') ||
        (movie.imdb_id !== null && typeof movie.imdb_id !== 'string')) throw new Error('Invalid movie details response');
    const year = movie.release_date
      ? parseInt(movie.release_date.split('-')[0], 10)
      : 0;

    return {
      id: movie.id,
      title: movie.title,
      year,
      rating: Math.round(movie.vote_average * 10) / 10,
      overview: this.truncateOverview(movie.overview),
      posterUrl: movie.poster_path
        ? `${TMDB_IMAGE_BASE_URL}${movie.poster_path}`
        : null,
      imdbId: movie.imdb_id,
      imdbUrl: movie.imdb_id
        ? `https://www.imdb.com/title/${movie.imdb_id}/`
        : null,
    };
  }

  private truncateOverview(overview: string, maxLength: number = 200): string {
    if (overview.length <= maxLength) {
      return overview;
    }
    return overview.substring(0, maxLength).trim() + '...';
  }
}

let tmdbService: TMDBService | null = null;

export function initTMDB(apiKey: string): TMDBService {
  tmdbService = new TMDBService(apiKey);
  return tmdbService;
}

export function getTMDB(): TMDBService {
  if (!tmdbService) {
    throw new Error('TMDB service not initialized');
  }
  return tmdbService;
}
