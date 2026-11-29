import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { STATIONS, type StationId } from '../config';
import type { Episode, Podcast, Song } from '../lib/api';
import { audioUrl, ensureGrant, grantValid, refreshGrant, type OdTrack } from '../lib/ondemand';

/** D'où vient la file d'un titre à la demande : une sélection de Marvin, ou le catalogue. */
export interface SongSource {
  title: string;
  /** La page qui affiche cette file (pour y revenir depuis le lecteur). */
  path: string;
}

export type Track =
  | { kind: 'live'; station: StationId }
  | { kind: 'episode'; episode: Episode; podcast: Podcast; queue: Episode[] }
  | { kind: 'song'; song: OdTrack; queue: OdTrack[]; source: SongSource | null };

export type Status = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

interface PlayerState {
  track: Track | null;
  status: Status;
  position: number;
  duration: number;
  rate: number;
  /** Ce que le direct joue en ce moment (pour la Media Session et le mini-lecteur). */
  liveSong: Song | null;
}

interface PlayerApi extends PlayerState {
  playLive: (station: StationId) => void;
  playEpisode: (episode: Episode, podcast: Podcast, queue?: Episode[]) => void;
  /** Un titre à la demande, et la file dont il fait partie (catalogue filtré, sélection de Marvin). */
  playSongs: (song: OdTrack, queue: OdTrack[], source?: SongSource | null) => void;
  toggle: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  skip: (delta: number) => void;
  setRate: (rate: number) => void;
  next: () => void;
  prev: () => void;
  setLiveSong: (song: Song | null) => void;
  /** Position mémorisée d'un épisode (0 si jamais écouté). */
  savedPosition: (episodeId: string) => number;
  isCurrent: (episodeId: string) => boolean;
  isCurrentSong: (songId: number) => boolean;
  stop: () => void;
}

const Ctx = createContext<PlayerApi | null>(null);

const POS_KEY = (id: string) => `lra.pos.${id}`;
const RATE_KEY = 'lra.rate';

function readPos(id: string): number {
  try {
    const v = Number(localStorage.getItem(POS_KEY(id)));
    return Number.isFinite(v) && v > 0 ? v : 0;
  } catch {
    return 0;
  }
}

function writePos(id: string, pos: number, duration: number) {
  try {
    // Fin d'épisode : on oublie la position, l'épisode est « écouté ».
    if (duration > 0 && pos > duration - 20) {
      localStorage.setItem(POS_KEY(id), '-1');
    } else {
      localStorage.setItem(POS_KEY(id), String(Math.floor(pos)));
    }
  } catch {
    /* stockage indisponible : on continue sans mémoire */
  }
}

// --- Deux voies audio --------------------------------------------------------
// `audio` est la voie qu'on entend et qu'on pilote ; `spare` est la voie
// d'enchaînement. À la demande, le titre suivant se charge sur `spare` pendant
// que le titre en cours finit, démarre au repère de l'antenne, et les deux
// voies ÉCHANGENT leurs rôles : il n'y a plus de blanc entre deux titres, le
// suivant entre pendant que le précédent sort — comme à la radio.
// Le direct et les podcasts n'utilisent que `audio`.
function makeAudio(): HTMLAudioElement {
  const el = new Audio();
  el.preload = 'none';
  el.crossOrigin = null;
  el.setAttribute('playsinline', 'true');
  return el;
}
const HAS_AUDIO = typeof Audio !== 'undefined';
// Hors navigateur les deux valent null : chaque fonction commence par `if (!audio) return`.
let audio = (HAS_AUDIO ? makeAudio() : null) as HTMLAudioElement;
let spare = (HAS_AUDIO ? makeAudio() : null) as HTMLAudioElement;

/** iOS ignore `volume` (il reste à 1) : pas de fondu possible, donc un recouvrement plus court. */
const CAN_FADE = (() => {
  if (!HAS_AUDIO) return false;
  try {
    const probe = new Audio();
    probe.volume = 0.5;
    return probe.volume === 0.5;
  } catch {
    return false;
  }
})();

/** Le suivant commence à se charger tant de secondes avant d'entrer. */
const MIX_PRELOAD_S = 20;

/**
 * Où le titre suivant entre, et où celui-ci se tait — les réglages de l'antenne :
 * un titre dont le silence de fin est repéré laisse entrer le suivant 4 s avant
 * (ou au repère posé à la main), un titre sans repère 2 s avant sa fin.
 */
function mixPlan(song: OdTrack, el: HTMLAudioElement): { start: number; end: number } {
  const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : song.length;
  const end = song.cueOut && song.cueOut < dur + 0.5 ? song.cueOut : dur;
  let overlap = song.cueOut ? (song.mixAt && song.mixAt < end ? end - song.mixAt : 4) : 2;
  // Sans fondu, deux titres à plein volume pendant 4 s se marchent dessus.
  if (!CAN_FADE) overlap = Math.min(overlap, 1);
  overlap = Math.max(0.5, Math.min(overlap, 8, dur / 4));
  return { start: end - overlap, end };
}

interface Mix {
  /** Le titre qui finit. */
  fromId: number;
  next: OdTrack;
  /** Le suivant est chargé et calé sur son début de son. */
  ready: boolean;
  /** On a lancé sa lecture. */
  started: boolean;
  failed: boolean;
}
let mix: Mix | null = null;
/** Le titre qui sort (son fondu en cours), après l'échange des voies. */
let tail: { el: HTMLAudioElement; timer: number; tick: () => void } | null = null;

function resetEl(el: HTMLAudioElement) {
  el.pause();
  el.removeAttribute('src');
  el.load();
  el.volume = 1;
}

function stopTail() {
  const t = tail;
  if (!t) return;
  tail = null;
  window.clearInterval(t.timer);
  t.el.removeEventListener('timeupdate', t.tick);
  t.el.removeEventListener('ended', t.tick);
  resetEl(t.el);
}

/** Fond le titre sortant jusqu'à `end`, puis libère sa voie. */
function fadeTail(el: HTMLAudioElement, end: number) {
  stopTail();
  const span = Math.max(0.3, end - el.currentTime);
  const tick = () => {
    if (tail?.el !== el) return;
    const left = end - el.currentTime;
    if (el.ended || el.paused || left <= 0.05) {
      stopTail();
      return;
    }
    if (CAN_FADE) el.volume = Math.max(0, Math.min(1, left / span));
  };
  // L'intervalle fait le fondu lisse ; `timeupdate` le tient quand la page est
  // en arrière-plan et que les minuteries sont ralenties.
  tail = { el, tick, timer: window.setInterval(tick, 50) };
  el.addEventListener('timeupdate', tick);
  el.addEventListener('ended', tick);
}

/** Abandonne tout enchaînement en cours : on a choisi autre chose, ou mis en pause. */
function cancelMix() {
  stopTail();
  const had = mix;
  mix = null;
  if (spare && (had || spare.getAttribute('src'))) resetEl(spare);
}

// iOS ne laisse une voie jouer sans geste que si elle a déjà joué sur un geste.
// Au premier toucher qui lance un titre, la voie d'enchaînement joue donc 50 ms
// de silence : elle pourra démarrer le titre suivant toute seule, écran verrouillé.
const SILENCE =
  'data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA';
let primed = false;
function primeSpare() {
  if (primed || !spare || spare.getAttribute('src')) return;
  primed = true;
  const el = spare;
  try {
    el.src = SILENCE;
    el.play()
      .then(() => {
        if (el.getAttribute('src') === SILENCE) resetEl(el);
      })
      .catch(() => {
        primed = false;
        if (el.getAttribute('src') === SILENCE) resetEl(el);
      });
  } catch {
    primed = false;
  }
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [track, setTrack] = useState<Track | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [liveSong, setLiveSongState] = useState<Song | null>(null);
  const [rate, setRateState] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem(RATE_KEY));
      return v >= 0.5 && v <= 3 ? v : 1;
    } catch {
      return 1;
    }
  });
  const trackRef = useRef<Track | null>(null);
  trackRef.current = track;
  // Les écouteurs de l'élément audio sont posés UNE fois : ils atteignent les
  // démarreurs par ces références, sinon ils garderaient ceux du premier rendu
  // (et, avec eux, la vitesse de lecture du premier rendu).
  const startEpisodeRef = useRef<(e: Episode, p: Podcast, q?: Episode[]) => void>(() => undefined);
  const startSongRef = useRef<(s: OdTrack, q: OdTrack[], src: SongSource | null, from?: number) => void>(() => undefined);
  /** Le titre à la demande demandé en dernier — connu tout de suite, avant le rendu. */
  const songIdRef = useRef<number | null>(null);
  const songPosRef = useRef(0);
  /** Mémoire des échecs de lecture d'un titre à la demande (cf. `recoverSong`). */
  const failRef = useRef({ id: 0, retried: false, streak: 0 });

  // --- Écouteurs de l'élément audio, posés une fois --------------------------
  useEffect(() => {
    if (!audio) return;
    // Les écouteurs sont sur les DEUX voies et ne retiennent que celle qu'on
    // pilote à l'instant de l'événement : après un enchaînement, les voies ont
    // échangé leurs rôles et rien n'est à re-poser.
    const mine = (e: Event) => e.currentTarget === audio;
    const onPlaying = (e: Event) => {
      if (!mine(e)) return;
      setStatus('playing');
      failRef.current.retried = false;
      failRef.current.streak = 0;
    };
    const onPause = (e: Event) => {
      if (!mine(e) || audio.ended) return;
      setStatus((s) => (s === 'idle' ? s : 'paused'));
    };
    const onWaiting = (e: Event) => {
      if (mine(e)) setStatus((s) => (s === 'paused' || s === 'idle' ? s : 'loading'));
    };

    // --- l'enchaînement de deux titres à la demande ---
    const nextOf = (t: Extract<Track, { kind: 'song' }>) => {
      const i = t.queue.findIndex((x) => x.id === t.song.id);
      return i >= 0 ? t.queue[i + 1] : undefined;
    };
    /** Charge le titre suivant sur la voie d'enchaînement, calé sur son début de son. */
    const prepareMix = (t: Extract<Track, { kind: 'song' }>, next: OdTrack) => {
      cancelMix();
      const m: Mix = { fromId: t.song.id, next, ready: false, started: false, failed: false };
      mix = m;
      // Autorisation trop courte : on laisse faire l'enchaînement simple, qui sait la renouveler.
      if (!grantValid()) {
        m.failed = true;
        return;
      }
      const el = spare;
      el.preload = 'auto';
      el.volume = 1;
      el.playbackRate = 1;
      el.src = audioUrl(next.id);
      el.addEventListener(
        'loadedmetadata',
        () => {
          if (mix !== m) return;
          if (next.cueIn) {
            try {
              el.currentTime = next.cueIn;
            } catch {
              /* on jouera du tout début */
            }
          }
          m.ready = true;
        },
        { once: true },
      );
      el.addEventListener(
        'error',
        () => {
          if (mix === m) m.failed = true;
        },
        { once: true },
      );
      el.load();
    };
    /** Les voies échangent leurs rôles : le suivant devient le titre en cours. */
    const handover = (t: Extract<Track, { kind: 'song' }>, m: Mix, end: number, audible: boolean) => {
      if (mix !== m) return;
      mix = null;
      const outgoing = audio;
      audio = spare;
      spare = outgoing;
      songIdRef.current = m.next.id;
      songPosRef.current = audio.currentTime;
      failRef.current = { id: 0, retried: false, streak: 0 };
      setTrack({ kind: 'song', song: m.next, queue: t.queue, source: t.source });
      setDuration(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : m.next.length || 0);
      setPosition(audio.currentTime);
      setStatus(audible ? 'playing' : 'loading');
      if (outgoing.ended || outgoing.paused) resetEl(outgoing);
      else fadeTail(outgoing, end);
    };
    /** Lance le suivant ; l'échange se fait quand il joue vraiment. */
    const startMix = (t: Extract<Track, { kind: 'song' }>, m: Mix, end: number) => {
      m.started = true;
      const incoming = spare;
      incoming
        .play()
        .then(() => handover(t, m, end, true))
        .catch((e: unknown) => {
          if (mix === m) {
            // Refusé avant l'échange : le titre en cours finit seul, puis l'enchaînement simple prend le relais.
            m.failed = true;
          } else if (audio === incoming && (e as { name?: string })?.name === 'NotAllowedError') {
            setStatus('paused');
          }
        });
    };

    const onTime = (e: Event) => {
      if (!mine(e)) return;
      const t = trackRef.current;
      setPosition(audio.currentTime);
      if (t?.kind === 'episode' && Number.isFinite(audio.duration)) {
        setDuration(audio.duration);
        if (Math.floor(audio.currentTime) % 5 === 0) writePos(t.episode.id, audio.currentTime, audio.duration);
      }
      if (t?.kind === 'song') {
        songPosRef.current = audio.currentTime;
        if (Number.isFinite(audio.duration)) setDuration(audio.duration);
        // L'autorisation d'écoute se renouvelle PENDANT qu'on écoute, pas entre deux titres.
        if (Math.floor(audio.currentTime) % 60 === 30) ensureGrant();
        // L'enchaînement : le suivant se charge 20 s avant d'entrer, puis entre au repère.
        // Pas tant que le titre précédent finit de sortir : il occupe encore l'autre voie.
        const next = tail ? undefined : nextOf(t);
        if (next) {
          const plan = mixPlan(t.song, audio);
          if (audio.currentTime >= plan.start - MIX_PRELOAD_S && (mix?.fromId !== t.song.id || mix.next.id !== next.id)) {
            prepareMix(t, next);
          }
          const m = mix;
          if (m && m.fromId === t.song.id && m.ready && !m.started && !m.failed && audio.currentTime >= plan.start) {
            startMix(t, m, plan.end);
          }
        }
      }
    };
    const onMeta = (e: Event) => {
      if (mine(e) && Number.isFinite(audio.duration)) setDuration(audio.duration);
    };
    const onEnded = (e: Event) => {
      if (!mine(e)) return;
      const t = trackRef.current;
      if (t?.kind === 'episode') {
        writePos(t.episode.id, audio.duration || 0, audio.duration || 0);
        const i = t.queue.findIndex((e) => e.id === t.episode.id);
        const nextEp = i >= 0 ? t.queue[i + 1] : undefined;
        if (nextEp) {
          startEpisodeRef.current(nextEp, t.podcast, t.queue);
          return;
        }
      }
      if (t?.kind === 'song') {
        const nextSong = nextOf(t);
        // Le titre a fini avant que le suivant soit entré (page en arrière-plan,
        // événements espacés, réseau lent) : s'il est prêt sur l'autre voie, on
        // passe dessus tout de suite, sans recharger.
        const m = mix;
        if (nextSong && m && m.fromId === t.song.id && m.next.id === nextSong.id && m.ready && !m.failed) {
          if (!m.started) startMix(t, m, 0);
          handover(t, m, 0, false);
          return;
        }
        if (nextSong) {
          startSongRef.current(nextSong, t.queue, t.source);
          return;
        }
      }
      setStatus('paused');
    };
    // Un titre à la demande qui ne se lit pas a deux causes ordinaires :
    // l'autorisation d'écoute a expiré (pause de plusieurs heures), ou le
    // fichier n'existe plus. Premier échec : on renouvelle l'autorisation et on
    // reprend au même endroit. Second échec sur le même titre : on passe au
    // suivant. Trois titres de suite en échec : on s'arrête (hors ligne, ou
    // accès retiré) plutôt que de dévaler toute la file.
    const recoverSong = (t: Extract<Track, { kind: 'song' }>) => {
      const f = failRef.current;
      if (f.id !== t.song.id) {
        f.id = t.song.id;
        f.retried = false;
      }
      if (!f.retried) {
        f.retried = true;
        const at = songPosRef.current;
        setStatus('loading');
        refreshGrant()
          .then(() => {
            if (songIdRef.current === t.song.id) startSongRef.current(t.song, t.queue, t.source, at);
          })
          .catch(() => setStatus('error'));
        return;
      }
      f.streak += 1;
      const i = t.queue.findIndex((x) => x.id === t.song.id);
      const nextSong = i >= 0 ? t.queue[i + 1] : undefined;
      if (nextSong && f.streak < 3) startSongRef.current(nextSong, t.queue, t.source);
      else setStatus('error');
    };
    const onError = (e: Event) => {
      if (!mine(e) || !audio.src) return;
      const t = trackRef.current;
      if (t?.kind === 'song') {
        recoverSong(t);
        return;
      }
      setStatus('error');
    };
    const voies = [audio, spare];
    const ecoutes: [string, (e: Event) => void][] = [
      ['playing', onPlaying],
      ['pause', onPause],
      ['waiting', onWaiting],
      ['timeupdate', onTime],
      ['loadedmetadata', onMeta],
      ['durationchange', onMeta],
      ['ended', onEnded],
      ['error', onError],
    ];
    for (const el of voies) for (const [nom, f] of ecoutes) el.addEventListener(nom, f);
    return () => {
      for (const el of voies) for (const [nom, f] of ecoutes) el.removeEventListener(nom, f);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Démarrages ----------------------------------------------------------
  const startLive = useCallback((station: StationId) => {
    if (!audio) return;
    const st = STATIONS[station];
    cancelMix();
    songIdRef.current = null;
    setTrack({ kind: 'live', station });
    setPosition(0);
    setDuration(0);
    setStatus('loading');
    audio.playbackRate = 1;
    // Un paramètre unique force une connexion neuve : jamais de tampon périmé.
    audio.src = `${st.stream}?app=${Date.now()}`;
    audio.load();
    audio.play().catch(() => setStatus('error'));
  }, []);

  const startEpisode = useCallback((episode: Episode, podcast: Podcast, queue: Episode[] = []) => {
    if (!audio) return;
    cancelMix();
    songIdRef.current = null;
    setTrack({ kind: 'episode', episode, podcast, queue });
    setStatus('loading');
    setDuration(episode.duration ?? 0);
    const from = readPos(episode.id);
    setPosition(from > 0 ? from : 0);
    audio.src = episode.url;
    audio.load();
    audio.playbackRate = rate;
    const seekThenPlay = () => {
      if (from > 0) {
        try {
          audio.currentTime = from;
        } catch {
          /* pas encore possible : on jouera du début */
        }
      }
      audio.play().catch(() => setStatus('error'));
    };
    if (from > 0) {
      audio.addEventListener('loadedmetadata', seekThenPlay, { once: true });
      // iOS ne déclenche pas toujours loadedmetadata avant play() : on lance quand même.
      audio.play().catch(() => undefined);
    } else {
      seekThenPlay();
    }
  }, [rate]);
  startEpisodeRef.current = startEpisode;

  const startSong = useCallback((song: OdTrack, queue: OdTrack[], source: SongSource | null, from = 0) => {
    if (!audio) return;
    cancelMix();
    songIdRef.current = song.id;
    songPosRef.current = from;
    setTrack({ kind: 'song', song, queue, source });
    setStatus('loading');
    setDuration(song.length || 0);
    setPosition(from);
    const go = () => {
      // On a pu demander un autre titre pendant le renouvellement de l'autorisation.
      if (songIdRef.current !== song.id) return;
      audio.playbackRate = 1; // la musique ne s'accélère pas : la vitesse est un réglage des podcasts
      audio.src = audioUrl(song.id);
      audio.load();
      if (from > 0) {
        audio.addEventListener(
          'loadedmetadata',
          () => {
            try {
              audio.currentTime = from;
            } catch {
              /* on jouera du début */
            }
          },
          { once: true },
        );
      }
      // Un échec de chargement arrive par l'événement `error` (cf. recoverSong) ;
      // ici ne reste que le refus de lecture automatique.
      audio.play().catch((e: unknown) => {
        if ((e as { name?: string })?.name === 'NotAllowedError') setStatus('paused');
      });
    };
    if (grantValid()) go();
    else refreshGrant().then(go).catch(() => setStatus('error'));
    ensureGrant();
  }, []);
  startSongRef.current = startSong;

  const playLive = useCallback(
    (station: StationId) => {
      const t = trackRef.current;
      if (t?.kind === 'live' && t.station === station && audio && !audio.paused) return;
      startLive(station);
    },
    [startLive],
  );

  const playEpisode = useCallback(
    (episode: Episode, podcast: Podcast, queue?: Episode[]) => {
      const t = trackRef.current;
      if (t?.kind === 'episode' && t.episode.id === episode.id && audio) {
        if (audio.paused) audio.play().catch(() => setStatus('error'));
        return;
      }
      startEpisode(episode, podcast, queue ?? [episode]);
    },
    [startEpisode],
  );

  const playSongs = useCallback(
    (song: OdTrack, queue: OdTrack[], source: SongSource | null = null) => {
      const t = trackRef.current;
      if (t?.kind === 'song' && t.song.id === song.id && audio && audio.src && status !== 'error') {
        if (audio.paused) audio.play().catch(() => undefined);
        return;
      }
      failRef.current = { id: 0, retried: false, streak: 0 };
      startSong(song, queue.length ? queue : [song], source);
      // Après `startSong` (qui remet la voie d'enchaînement à zéro), et dans le geste du toucher.
      primeSpare();
    },
    [startSong, status],
  );

  const pause = useCallback(() => {
    if (!audio) return;
    const t = trackRef.current;
    if (t?.kind === 'live') {
      // Un direct ne se met pas en pause : on coupe le flux pour arrêter de télécharger.
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      setStatus('paused');
      return;
    }
    if (t?.kind === 'episode') writePos(t.episode.id, audio.currentTime, audio.duration || 0);
    // Une pause coupe aussi la fin du titre précédent si elle sonnait encore, et
    // retient un suivant qui s'apprêtait à entrer (il se re-préparera à la reprise).
    stopTail();
    if (mix?.started) cancelMix();
    audio.pause();
  }, []);

  const toggle = useCallback(() => {
    if (!audio) return;
    const t = trackRef.current;
    if (!t) return;
    if (status === 'playing' || status === 'loading') {
      pause();
      return;
    }
    if (t.kind === 'live') startLive(t.station);
    else if (t.kind === 'song' && status === 'error') {
      // Après un échec, « lecture » retente pour de bon, à l'endroit où l'on était.
      failRef.current = { id: 0, retried: false, streak: 0 };
      startSong(t.song, t.queue, t.source, songPosRef.current);
    } else {
      setStatus('loading');
      audio.play().catch(() => setStatus('error'));
    }
  }, [status, pause, startLive, startSong]);

  const seek = useCallback((seconds: number) => {
    const kind = trackRef.current?.kind;
    if (!audio || (kind !== 'episode' && kind !== 'song')) return;
    const d = audio.duration || duration || 0;
    const target = Math.max(0, d ? Math.min(seconds, d - 0.5) : seconds);
    try {
      audio.currentTime = target;
      setPosition(target);
    } catch {
      /* ignoré */
    }
  }, [duration]);

  const skip = useCallback((delta: number) => seek((audio?.currentTime ?? 0) + delta), [seek]);

  const setRate = useCallback((r: number) => {
    setRateState(r);
    try {
      localStorage.setItem(RATE_KEY, String(r));
    } catch {
      /* ignoré */
    }
    if (audio && trackRef.current?.kind === 'episode') audio.playbackRate = r;
  }, []);

  const step = useCallback(
    (dir: 1 | -1) => {
      const t = trackRef.current;
      if (t?.kind === 'song') {
        // « Précédent » en cours de titre le reprend au début, comme sur n'importe quel lecteur.
        if (dir === -1 && audio && audio.currentTime > 3) {
          audio.currentTime = 0;
          setPosition(0);
          return;
        }
        const i = t.queue.findIndex((x) => x.id === t.song.id);
        const target = i >= 0 ? t.queue[i + dir] : undefined;
        if (target) {
          failRef.current = { id: 0, retried: false, streak: 0 };
          startSong(target, t.queue, t.source);
        }
        return;
      }
      if (t?.kind !== 'episode') return;
      const i = t.queue.findIndex((e) => e.id === t.episode.id);
      const target = i >= 0 ? t.queue[i + dir] : undefined;
      if (target) startEpisode(target, t.podcast, t.queue);
    },
    [startEpisode, startSong],
  );
  const next = useCallback(() => step(1), [step]);
  const prev = useCallback(() => step(-1), [step]);

  const stop = useCallback(() => {
    if (!audio) return;
    pause();
    cancelMix();
    setTrack(null);
    setStatus('idle');
  }, [pause]);

  const setLiveSong = useCallback((s: Song | null) => setLiveSongState(s), []);

  // --- Media Session (écran verrouillé, écouteurs, voiture) -------------------
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (!track) {
      ms.metadata = null;
      return;
    }
    if (track.kind === 'live') {
      const st = STATIONS[track.station];
      ms.metadata = new MediaMetadata({
        title: liveSong?.title || st.name,
        artist: liveSong?.artist || (track.station === 'fr' ? 'En direct' : 'Live'),
        album: st.name,
        artwork: liveSong?.art
          ? [{ src: liveSong.art, sizes: '512x512', type: 'image/jpeg' }]
          : [{ src: new URL('icons/icon-512.png', document.baseURI).href, sizes: '512x512', type: 'image/png' }],
      });
    } else if (track.kind === 'song') {
      ms.metadata = new MediaMetadata({
        title: track.song.title,
        artist: track.song.artist,
        album: track.song.album || track.source?.title || 'La Radio AI',
        artwork: [
          track.song.art
            ? { src: track.song.art, sizes: '512x512', type: 'image/jpeg' }
            : { src: new URL('icons/icon-512.png', document.baseURI).href, sizes: '512x512', type: 'image/png' },
        ],
      });
    } else {
      ms.metadata = new MediaMetadata({
        title: track.episode.title,
        artist: track.podcast.title,
        album: 'La Radio AI',
        artwork: [{ src: track.episode.art ?? track.podcast.art, sizes: '512x512', type: 'image/png' }],
      });
    }
  }, [track, liveSong]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (a: MediaSessionAction, h: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(a, h);
      } catch {
        /* action non supportée */
      }
    };
    set('play', () => toggle());
    set('pause', () => pause());
    set('stop', () => stop());
    if (track?.kind === 'episode' || track?.kind === 'song') {
      const music = track.kind === 'song';
      set('seekbackward', (d) => skip(-(d.seekOffset ?? (music ? 10 : 15))));
      set('seekforward', (d) => skip(d.seekOffset ?? (music ? 10 : 30)));
      set('seekto', (d) => (d.seekTime != null ? seek(d.seekTime) : undefined));
      set('nexttrack', () => next());
      set('previoustrack', () => prev());
    } else {
      set('seekbackward', null);
      set('seekforward', null);
      set('seekto', null);
      set('nexttrack', null);
      set('previoustrack', null);
    }
  }, [track, toggle, pause, stop, skip, seek, next, prev]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = status === 'playing' ? 'playing' : status === 'paused' ? 'paused' : 'none';
      if ((track?.kind === 'episode' || track?.kind === 'song') && duration > 0 && position <= duration) {
        navigator.mediaSession.setPositionState({ duration, position, playbackRate: track.kind === 'song' ? 1 : rate });
      }
    } catch {
      /* ignoré */
    }
  }, [status, position, duration, rate, track]);

  const value = useMemo<PlayerApi>(
    () => ({
      track,
      status,
      position,
      duration,
      rate,
      liveSong,
      playLive,
      playEpisode,
      playSongs,
      toggle,
      pause,
      seek,
      skip,
      setRate,
      next,
      prev,
      setLiveSong,
      savedPosition: readPos,
      isCurrent: (id: string) => track?.kind === 'episode' && track.episode.id === id,
      isCurrentSong: (id: number) => track?.kind === 'song' && track.song.id === id,
      stop,
    }),
    [track, status, position, duration, rate, liveSong, playLive, playEpisode, playSongs, toggle, pause, seek, skip, setRate, next, prev, setLiveSong, stop],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePlayer(): PlayerApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('usePlayer hors PlayerProvider');
  return v;
}
