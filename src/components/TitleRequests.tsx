import { useCallback, useEffect, useRef, useState } from 'react';
import { formatDuration } from '../lib/format';
import {
  fetchRequests,
  OdError,
  requestTitle,
  searchOutside,
  type OdOffer,
  type OdRequest,
  type OdRequestState,
} from '../lib/ondemand';
import { useSettings } from '../lib/settings';
import { Check, Close, Play, Search, Spinner } from './Icons';

// Un titre absent du catalogue se DEMANDE : on le cherche hors catalogue, on le
// demande, et la radio l'écoute avant de l'accepter. L'app ne télécharge rien
// et ne promet rien : elle montre où en est la demande.

/** Les demandes de ce code. Relues toutes les 30 s tant que l'une d'elles est en route. */
export function useRequests() {
  const [data, setData] = useState<{ requests: OdRequest[]; left: number } | null>(null);
  const refresh = useCallback(async () => {
    try {
      setData(await fetchRequests());
    } catch {
      /* hors ligne, ou session close : la page s'en occupe ailleurs */
    }
  }, []);
  useEffect(() => {
    refresh();
  }, [refresh]);
  const pending = !!data?.requests.some((r) => r.etat === 'attente' || r.etat === 'preparation');
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => document.visibilityState === 'visible' && refresh(), 30_000);
    return () => clearInterval(t);
  }, [pending, refresh]);
  return { data, refresh };
}

// ----------------------------------------------------------- « Vos demandes » ---
interface StripProps {
  requests: OdRequest[];
  onPlay: (trackId: number) => void;
}

export function RequestStrip({ requests, onPlay }: StripProps) {
  const { s } = useSettings();
  if (!requests.length) return null;
  return (
    <>
      <h2 className="section-title">{s.ondemand.requests}</h2>
      <div className="sel-strip">
        {requests.map((r) => {
          const body = (
            <>
              <span className="sel-card-title">{r.title}</span>
              <span className="req-meta">
                <span className="req-artist">{r.artist}</span>
                <span className={`req-state ${r.etat}`}>
                  {r.etat === 'disponible' ? <Play size={12} /> : <i />}
                  {s.ondemand.requestStates[r.etat]}
                </span>
              </span>
            </>
          );
          // Seul un titre arrivé se touche : les autres disent où ils en sont, sans faire semblant d'être des boutons.
          return r.etat === 'disponible' && r.trackId ? (
            <button key={r.id} className="sel-card req-card" onClick={() => onPlay(r.trackId as number)}>
              {body}
            </button>
          ) : (
            <div key={r.id} className={`sel-card req-card still${r.etat === 'refusee' ? ' off' : ''}`}>
              {body}
            </div>
          );
        })}
      </div>
    </>
  );
}

// ------------------------------------------------- chercher hors du catalogue ---
type Sent = 'sending' | OdRequestState;

interface OutsideProps {
  /** Ce qui est tapé dans la recherche du catalogue. */
  q: string;
  /** Demandes encore possibles aujourd'hui (`null` tant qu'on ne sait pas). */
  left: number | null;
  onPlay: (trackId: number) => void;
  /** Le panneau s'ouvre ou se ferme ; `requested` = on y a demandé quelque chose. */
  onOpenChange: (open: boolean, requested: boolean) => void;
}

export function OutsideSearch({ q, left, onPlay, onOpenChange }: OutsideProps) {
  const { s } = useSettings();
  const query = q.trim().replace(/\s+/g, ' ');
  const [panel, setPanel] = useState<{ q: string; offers: OdOffer[] | null; error: string | null } | null>(null);
  const [sent, setSent] = useState<Record<string, Sent>>({});
  const [rowError, setRowError] = useState<string | null>(null);
  const run = useRef(0);
  const requested = Object.values(sent).filter((v) => v !== 'sending').length;

  const errorText = (code: string) => s.ondemand.errors[code] ?? s.ondemand.errors.defaut;

  const search = async () => {
    if (query.length < 2) return;
    const mine = ++run.current;
    setPanel({ q: query, offers: null, error: null });
    setRowError(null);
    if (!panel) onOpenChange(true, false);
    try {
      const offers = await searchOutside(query);
      if (run.current === mine) setPanel({ q: query, offers, error: null });
    } catch (err) {
      if (run.current === mine) setPanel({ q: query, offers: [], error: errorText(err instanceof OdError ? err.code : 'defaut') });
    }
  };

  const close = () => {
    run.current++;
    setPanel(null);
    setSent({});
    setRowError(null);
    onOpenChange(false, requested > 0);
  };

  const ask = async (o: OdOffer) => {
    setSent((m) => ({ ...m, [o.offer]: 'sending' }));
    setRowError(null);
    try {
      const r = await requestTitle(o.offer);
      setSent((m) => ({ ...m, [o.offer]: r.etat }));
    } catch (err) {
      setSent((m) => {
        const { [o.offer]: _gone, ...rest } = m;
        return rest;
      });
      setRowError(errorText(err instanceof OdError ? err.code : 'defaut'));
    }
  };

  const remaining = left == null ? null : Math.max(0, left - requested);
  const sameQuery = panel?.q === query;

  return (
    <>
      {/* Fermé : toujours une ligne de même hauteur, rien ne saute quand on tape la
          deuxième lettre. Ouvert : l'en-tête du panneau prend exactement sa place. */}
      {!panel && (
        <div className="od-missing">
          {query.length >= 2 ? (
            <button type="button" onClick={search}>
              <Search size={16} />
              <span>{s.ondemand.missingAsk(query)}</span>
            </button>
          ) : (
            <span>{s.ondemand.missing}</span>
          )}
        </div>
      )}

      {panel && (
        <section className="card out" aria-live="polite">
          <div className="out-head">
            {/* La recherche a changé depuis : l'en-tête propose de relancer, à la même place. */}
            {query.length >= 2 && !sameQuery ? (
              <button type="button" className="out-again" onClick={search}>
                <Search size={16} />
                <span>{s.ondemand.missingAsk(query)}</span>
              </button>
            ) : (
              <div className="card-label">{s.ondemand.outsideTitle}</div>
            )}
            <button type="button" className="field-clear" onClick={close} aria-label={s.ondemand.close}>
              <Close size={18} />
            </button>
          </div>

          {!panel.offers && (
            <div className="out-wait">
              <Spinner size={22} />
            </div>
          )}
          {panel.error && <p className="out-note error">{panel.error}</p>}
          {panel.offers && !panel.error && panel.offers.length === 0 && <p className="out-note">{s.ondemand.outsideNone}</p>}

          {panel.offers && panel.offers.length > 0 && (
            <ul className="out-list">
              {panel.offers.map((o) => {
                const state: Sent | null = sent[o.offer] ?? o.etat;
                const playable = state === 'disponible' && o.trackId;
                return (
                  <li key={o.offer} className="out-row">
                    <span className="row-text">
                      <span className="row-title">{o.title}</span>
                      {/* La durée d'abord : entre deux versions d'un même titre, c'est elle qui tranche. */}
                      <span className="out-sub">
                        <b>{formatDuration(o.length)}</b> · {o.album ? `${o.artist} · ${o.album}` : o.artist}
                      </span>
                    </span>
                    <span className="out-act">
                      {playable ? (
                        <button type="button" className="btn ghost" onClick={() => onPlay(o.trackId as number)}>
                          <Play size={14} />
                          {s.ondemand.inCatalogue}
                        </button>
                      ) : state === 'sending' ? (
                        <span className="out-state">
                          <Spinner size={18} />
                        </span>
                      ) : state ? (
                        <span className="out-state ok">
                          <Check size={15} />
                          {s.ondemand.requested}
                        </span>
                      ) : (
                        <button type="button" className="btn" disabled={remaining === 0} onClick={() => ask(o)}>
                          {s.ondemand.request}
                        </button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}

          {rowError && (
            <p className="out-note error" role="alert">
              {rowError}
            </p>
          )}
          {panel.offers && panel.offers.length > 0 && (
            <p className="out-note">
              {s.ondemand.outsideHint}
              {remaining != null && <> {s.ondemand.outsideLeft(remaining)}</>}
            </p>
          )}
        </section>
      )}
    </>
  );
}
