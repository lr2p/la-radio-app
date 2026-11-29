import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Close, Lock, Search, Shuffle, Spinner } from '../components/Icons';
import { SongList, type SongState } from '../components/SongList';
import {
  askMarvin,
  ensureGrant,
  flat,
  isUnlocked,
  lock,
  OdError,
  onLockChange,
  savedPlaylists,
  unlock,
  type OdTrack,
} from '../lib/ondemand';
import { useCatalogue } from '../lib/useCatalogue';
import { useSettings } from '../lib/settings';
import { usePlayer } from '../player/PlayerContext';

const PAGE = 50;
const PROMPT_MAX = 300;

// Ce qu'on avait tapé et filtré, gardé le temps de la visite : on revient du
// lecteur plein écran là où on était, pas devant un catalogue remis à zéro.
const memo = { q: '', famille: '', prompt: '' };

export default function OnDemand() {
  const { s } = useSettings();
  const unlocked = useSyncExternalStore(onLockChange, isUnlocked);
  return (
    <main className="page">
      <header className="page-head">
        <h1>{s.ondemand.title}</h1>
        <p>{s.ondemand.subtitle}</p>
      </header>
      {unlocked ? <Unlocked /> : <Locked />}
    </main>
  );
}

function errorText(table: Record<string, string>, code: string): string {
  return table[code] ?? table.defaut;
}

// ------------------------------------------------------------------ le code ---
function Locked() {
  const { s } = useSettings();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enough = code.replace(/[^a-z0-9]/gi, '').length >= 8;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!enough || busy) return;
    setBusy(true);
    setError(null);
    try {
      await unlock(code);
    } catch (err) {
      setError(errorText(s.ondemand.errors, err instanceof OdError ? err.code : 'defaut'));
      setBusy(false);
    }
  };

  return (
    <section className="card od-lock">
      <div className="od-lock-badge">
        <Lock size={20} />
      </div>
      <h2>{s.ondemand.invite}</h2>
      <p>{s.ondemand.inviteHint}</p>
      <form className="od-form" onSubmit={submit}>
        <label className="field">
          <input
            className="code-input"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              setError(null);
            }}
            placeholder="XXXX-XXXX-XXXX"
            aria-label={s.ondemand.codeLabel}
            aria-invalid={!!error}
            autoCapitalize="characters"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="go"
            maxLength={24}
          />
        </label>
        <button className="btn" type="submit" disabled={!enough || busy}>
          {busy ? <Spinner size={20} /> : s.ondemand.enter}
        </button>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

// ------------------------------------------------------------- une fois entré ---
function Unlocked() {
  const { s, lang } = useSettings();
  const p = usePlayer();
  const nav = useNavigate();
  const { catalogue, error, retry } = useCatalogue();

  // L'autorisation d'écoute se renouvelle ici, pendant qu'on regarde la liste :
  // au moment du toucher, la lecture part sans attendre une requête.
  useEffect(() => {
    ensureGrant();
    const onVisible = () => document.visibilityState === 'visible' && ensureGrant();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // --- Marvin
  const [prompt, setPromptState] = useState(memo.prompt);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const setPrompt = (v: string) => {
    memo.prompt = v;
    setPromptState(v);
    setAskError(null);
  };
  // Relu quand une demande aboutit ou échoue : la liste gardée a pu changer.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const playlists = useMemo(() => savedPlaylists(), [asking]);

  const ask = async (e?: FormEvent) => {
    e?.preventDefault();
    const q = prompt.trim();
    if (asking) return;
    if (q.length < 3) {
      setAskError(s.ondemand.errors.demande_vide);
      promptRef.current?.focus();
      return;
    }
    setAsking(true);
    setAskError(null);
    try {
      const pl = await askMarvin(q, lang);
      memo.prompt = '';
      // Si on est parti ailleurs entre-temps, on n'arrache pas l'auditeur à ce
      // qu'il fait : la sélection l'attend dans « Vos sélections ».
      if (here.current) nav(`/ondemand/selection/${pl.id}`);
    } catch (err) {
      if (here.current) setAskError(errorText(s.ondemand.errors, err instanceof OdError ? err.code : 'defaut'));
    } finally {
      if (here.current) setAsking(false);
    }
  };

  // --- catalogue
  const [q, setQState] = useState(memo.q);
  const [famille, setFamilleState] = useState(memo.famille);
  const [shown, setShown] = useState(PAGE);
  const setQ = (v: string) => {
    memo.q = v;
    setQState(v);
    setShown(PAGE);
  };
  const setFamille = (v: string) => {
    memo.famille = v;
    setFamilleState(v);
    setShown(PAGE);
  };

  const filtered = useMemo(() => {
    if (!catalogue) return [];
    const words = flat(q).split(' ').filter(Boolean);
    return catalogue.tracks.filter((t) => (!famille || t.famille === famille) && words.every((w) => t.hay.includes(w)));
  }, [catalogue, q, famille]);
  const visible = useMemo(() => filtered.slice(0, shown), [filtered, shown]);

  const source = useMemo(
    () => ({ title: famille ? s.ondemand.familles[famille] ?? s.ondemand.catalogue : s.ondemand.catalogue, path: '/ondemand' }),
    [famille, s],
  );
  const { playSongs, pause } = p;
  const currentId = p.track?.kind === 'song' ? p.track.song.id : null;
  const state: SongState = currentId == null ? null : p.status === 'playing' ? 'playing' : p.status === 'loading' ? 'loading' : 'paused';
  const live = useRef({ currentId, state });
  live.current = { currentId, state };
  const pick = useCallback(
    (song: OdTrack) => {
      if (live.current.currentId === song.id && live.current.state === 'playing') pause();
      else playSongs(song, filtered, source);
    },
    [filtered, source, playSongs, pause],
  );
  const shuffle = () => {
    if (!filtered.length) return;
    const mixed = [...filtered];
    for (let i = mixed.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [mixed[i], mixed[j]] = [mixed[j], mixed[i]];
    }
    playSongs(mixed[0], mixed, source);
  };

  return (
    <>
      <section className="card ask">
        <div className="card-label">{s.ondemand.askTitle}</div>
        <p className="ask-hint">{s.ondemand.askHint}</p>
        <form onSubmit={ask}>
          <label className="field area">
            <textarea
              ref={promptRef}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value.slice(0, PROMPT_MAX))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) ask(e);
              }}
              placeholder={s.ondemand.askPlaceholder}
              aria-label={s.ondemand.askTitle}
              rows={2}
              enterKeyHint="send"
              disabled={asking}
            />
          </label>
          {/* Toujours là : les faire disparaître à la première lettre ferait sauter
              le bouton sous le doigt et tout le catalogue avec. */}
          <div className="chips scroll">
            {s.ondemand.suggestions.map((sug) => (
              <button
                key={sug}
                type="button"
                className="chip"
                disabled={asking}
                onClick={() => {
                  setPrompt(sug);
                  promptRef.current?.focus();
                }}
              >
                {sug}
              </button>
            ))}
          </div>
          <div className="ask-foot">
            <span className={`ask-status${askError ? ' error' : ''}`} role="status" aria-live="polite">
              {asking ? <span className="ask-wait">{s.ondemand.askWaiting}</span> : askError}
            </span>
            <button className="btn" type="submit" disabled={asking}>
              {asking ? <Spinner size={20} /> : s.ondemand.askSend}
            </button>
          </div>
        </form>
      </section>

      {playlists.length > 0 && (
        <>
          <h2 className="section-title">{s.ondemand.selections}</h2>
          <div className="sel-strip">
            {playlists.map((pl) => (
              <Link key={pl.id} to={`/ondemand/selection/${pl.id}`} className="sel-card">
                <span className="sel-card-title">{pl.title}</span>
                <span className="sel-card-sub">{s.ondemand.count(pl.tracks.length)}</span>
              </Link>
            ))}
          </div>
        </>
      )}

      <div className="od-cat-head">
        <h2 className="section-title">{s.ondemand.catalogue}</h2>
        {catalogue && <span className="od-count">{s.ondemand.count(filtered.length)}</span>}
      </div>

      {!catalogue && !error && (
        <div className="center">
          <Spinner size={28} />
        </div>
      )}
      {error && (
        <div className="center">
          <p>{errorText(s.ondemand.errors, error === 'reseau' ? 'reseau' : 'catalogue_indisponible')}</p>
          <button className="btn ghost" onClick={retry}>
            {s.podcasts.retry}
          </button>
        </div>
      )}

      {catalogue && (
        <>
          <label className="field">
            <Search size={20} />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={s.ondemand.search}
              aria-label={s.ondemand.search}
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="search"
            />
            {q && (
              <button type="button" className="field-clear" onClick={() => setQ('')} aria-label={s.ondemand.clear}>
                <Close size={18} />
              </button>
            )}
          </label>
          <div className="chips scroll">
            <button className={`chip${famille === '' ? ' on' : ''}`} onClick={() => setFamille('')}>
              {s.ondemand.all}
            </button>
            {catalogue.familles.map((f) => (
              <button key={f.id} className={`chip${famille === f.id ? ' on' : ''}`} onClick={() => setFamille(f.id)}>
                {s.ondemand.familles[f.id] ?? f.id}
              </button>
            ))}
          </div>

          {filtered.length > 1 && (
            <button className="btn ghost od-shuffle" onClick={shuffle}>
              <Shuffle size={18} />
              {s.ondemand.shuffle}
            </button>
          )}
          {filtered.length === 0 && <p className="center">{s.ondemand.noResult}</p>}
          <SongList songs={visible} currentId={currentId} state={state} onPick={pick} />
          {filtered.length > shown && (
            <div className="center">
              <button className="btn ghost" onClick={() => setShown((n) => n + PAGE * 2)}>
                {s.ondemand.loadMore}
              </button>
            </div>
          )}
        </>
      )}

      <div className="center od-signout">
        <button onClick={lock}>{s.ondemand.signOut}</button>
      </div>
    </>
  );
}
