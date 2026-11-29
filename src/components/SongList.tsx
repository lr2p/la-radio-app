import { memo } from 'react';
import type { OdTrack } from '../lib/ondemand';
import { formatDuration } from '../lib/format';
import { Bars, Play, Spinner } from './Icons';

export type SongState = 'playing' | 'loading' | 'paused' | null;

interface Props {
  songs: OdTrack[];
  /** Le titre en cours dans le lecteur (s'il est dans cette liste) et son état. */
  currentId: number | null;
  state: SongState;
  onPick: (song: OdTrack) => void;
  /** Entrée en cascade : pour une sélection qui vient d'arriver, pas pour un catalogue qu'on filtre. */
  stagger?: boolean;
}

/**
 * La liste de titres, commune au catalogue et aux sélections de Marvin.
 * Mémoïsée : le lecteur publie sa position plusieurs fois par seconde, et une
 * liste de deux cents rangées n'a aucune raison de se redessiner à ce rythme.
 */
export const SongList = memo(function SongList({ songs, currentId, state, onPick, stagger }: Props) {
  return (
    <ul className={`songs${stagger ? ' stagger' : ''}`}>
      {songs.map((song, i) => {
        const current = song.id === currentId;
        return (
          <li
            key={song.id}
            className={`song${current ? ' current' : ''}`}
            style={stagger ? { ['--i' as string]: Math.min(i, 14) } : undefined}
          >
            <button className="song-main" onClick={() => onPick(song)} aria-current={current ? 'true' : undefined}>
              <span className="song-art">
                {song.art && <img src={song.art} alt="" loading="lazy" decoding="async" />}
                {current && (
                  <span className="song-state">
                    {state === 'loading' ? <Spinner size={20} /> : state === 'playing' ? <Bars size={18} /> : <Play size={20} />}
                  </span>
                )}
              </span>
              <span className="row-text">
                <span className="row-title">{song.title}</span>
                <span className="row-sub">{song.artist}</span>
              </span>
              <span className="song-dur">{formatDuration(song.length)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
});
