import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { ChevronLeft, Play, Spinner, Trash } from '../components/Icons';
import { SongList, type SongState } from '../components/SongList';
import { ensureGrant, forgetPlaylist, isUnlocked, onLockChange, savedPlaylists, type OdTrack } from '../lib/ondemand';
import { useCatalogue } from '../lib/useCatalogue';
import { frTypo } from '../lib/format';
import { useSettings } from '../lib/settings';
import { usePlayer } from '../player/PlayerContext';

/** Une sélection de Marvin : son titre, son mot, et les titres dans l'ordre où il les a rangés. */
export default function Selection() {
  const { id } = useParams();
  const { s } = useSettings();
  const p = usePlayer();
  const nav = useNavigate();
  const unlocked = useSyncExternalStore(onLockChange, isUnlocked);
  const { catalogue, error, retry } = useCatalogue();
  const playlist = useMemo(() => savedPlaylists().find((x) => x.id === id) ?? null, [id]);

  useEffect(() => {
    ensureGrant();
  }, []);

  // Un titre retiré du catalogue depuis la sélection disparaît simplement de la liste.
  const songs = useMemo(
    () => (catalogue && playlist ? playlist.tracks.map((t) => catalogue.byId.get(t)).filter((t): t is OdTrack => !!t) : []),
    [catalogue, playlist],
  );
  const source = useMemo(() => ({ title: playlist?.title ?? '', path: `/ondemand/selection/${id}` }), [playlist, id]);

  const { playSongs, pause } = p;
  const inList = p.track?.kind === 'song' && songs.some((x) => x.id === (p.track as { song: OdTrack }).song.id);
  const currentId = inList && p.track?.kind === 'song' ? p.track.song.id : null;
  const state: SongState = currentId == null ? null : p.status === 'playing' ? 'playing' : p.status === 'loading' ? 'loading' : 'paused';
  const live = useRef({ currentId, state });
  live.current = { currentId, state };
  const pick = useCallback(
    (song: OdTrack) => {
      if (live.current.currentId === song.id && live.current.state === 'playing') pause();
      else playSongs(song, songs, source);
    },
    [songs, source, playSongs, pause],
  );

  if (!unlocked) return <Navigate to="/ondemand" replace />;

  const back = (
    <Link to="/ondemand" className="back">
      <ChevronLeft size={20} />
      {s.ondemand.back}
    </Link>
  );

  if (!playlist) {
    return (
      <main className="page">
        {back}
        <p className="center">{s.ondemand.gone}</p>
      </main>
    );
  }

  return (
    <main className="page">
      {back}
      <div className="sel-kicker">{s.ondemand.bySelection}</div>
      <h1 className="sel-title">{playlist.title}</h1>
      {playlist.note && <blockquote className="sel-note">{frTypo(playlist.note)}</blockquote>}
      <p className="sel-ask">
        {frTypo(`${s.ondemand.yourRequest} : « ${playlist.prompt} »`)}
      </p>

      {!catalogue && !error && (
        <div className="center">
          <Spinner size={28} />
        </div>
      )}
      {error && (
        <div className="center">
          <p>{s.ondemand.errors[error === 'reseau' ? 'reseau' : 'catalogue_indisponible']}</p>
          <button className="btn ghost" onClick={retry}>
            {s.podcasts.retry}
          </button>
        </div>
      )}

      {catalogue && (
        <>
          <div className="sel-actions">
            <button className="btn" onClick={() => songs[0] && playSongs(songs[0], songs, source)} disabled={!songs.length}>
              <Play size={18} />
              {s.ondemand.playAll}
            </button>
            <span className="od-count">{s.ondemand.count(songs.length)}</span>
            <button
              className="sel-forget"
              aria-label={s.ondemand.forget}
              onClick={() => {
                forgetPlaylist(playlist.id);
                nav('/ondemand', { replace: true });
              }}
            >
              <Trash size={20} />
            </button>
          </div>
          <SongList songs={songs} currentId={currentId} state={state} onPick={pick} stagger />
        </>
      )}
    </main>
  );
}
