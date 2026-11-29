// L'écoute à la demande : le client du service `app-api` (voir config.ts).
//
// Trois choses vivent dans le stockage local, et rien d'autre :
//   lra.od.token      le jeton de session (30 jours) rendu en échange du code ;
//   lra.od.grant      l'autorisation d'écoute (6 heures), renouvelée en silence ;
//   lra.od.playlists  les dernières sélections de Marvin, pour les réécouter.
// Le code d'invitation lui-même n'est JAMAIS gardé.
//
// Un titre absent du catalogue peut être DEMANDÉ : le service le cherche hors
// catalogue, la demande attend l'accord de la radio, et le titre accepté rejoint
// le catalogue. Rien n'est gardé ici pour ça : l'état des demandes vit côté serveur.
import { ONDEMAND_API, type Lang } from '../config';

export interface OdTrack {
  id: number;
  artist: string;
  title: string;
  album: string | null;
  famille: string;
  /** Durée en secondes. */
  length: number;
  art: string | null;
  /** Le mot de Marvin sur ce titre (écrit en français), s'il en a un. */
  note: string | null;
  /** Artiste + titre + album + famille, sans accents ni ponctuation : ce que la recherche compare. */
  hay: string;
  /**
   * Les repères d'enchaînement de l'antenne, en secondes, quand le titre en a :
   * où commence le son, où il finit, et où le titre SUIVANT entre. Le lecteur
   * s'en sert pour enchaîner comme la radio (cf. PlayerContext).
   */
  cueIn: number | null;
  cueOut: number | null;
  mixAt: number | null;
}

export interface OdCatalogue {
  builtAt: string | null;
  familles: { id: string; n: number }[];
  tracks: OdTrack[];
  byId: Map<number, OdTrack>;
}

export interface OdPlaylist {
  id: string;
  title: string;
  note: string;
  prompt: string;
  lang: Lang;
  tracks: number[];
  at: number;
}

/** Une erreur du service : `code` est le mot rendu par le serveur (`code_invalide`…), ou `reseau`. */
export class OdError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 0) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const K_TOKEN = 'lra.od.token';
const K_GRANT = 'lra.od.grant';
const K_PLAYLISTS = 'lra.od.playlists';
const PLAYLISTS_KEPT = 12;
/** En dessous de ce reste de validité, on renouvelle l'autorisation d'écoute. */
const GRANT_MARGIN_S = 3 * 3600;

interface Stamped {
  v: string;
  exp: number;
}

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function write(key: string, value: unknown) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* stockage indisponible : la session ne survivra pas au rechargement, c'est tout */
  }
}
const now = () => Math.floor(Date.now() / 1000);

// L'état vit aussi en mémoire : un stockage refusé (navigation privée) ne doit
// pas empêcher d'écouter pendant la visite.
let token: Stamped | null = read<Stamped>(K_TOKEN);
let grant: Stamped | null = read<Stamped>(K_GRANT);

// --- verrouillage : les pages s'y abonnent -----------------------------------
const listeners = new Set<() => void>();
export function onLockChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
function emit() {
  listeners.forEach((cb) => cb());
}

export function isUnlocked(): boolean {
  return !!token && token.exp > now();
}

/** Oublie la session sur cet appareil (les sélections gardées restent). */
export function lock() {
  token = null;
  grant = null;
  catalogue = null;
  write(K_TOKEN, null);
  write(K_GRANT, null);
  emit();
}

// --- appels ------------------------------------------------------------------
async function call<T>(path: string, init: RequestInit, timeoutMs: number, auth: boolean): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let r: Response;
  try {
    r = await fetch(`${ONDEMAND_API}${path}`, {
      ...init,
      cache: 'no-store',
      signal: ctrl.signal,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(auth && token ? { Authorization: `Bearer ${token.v}` } : {}),
      },
    });
  } catch {
    throw new OdError('reseau');
  } finally {
    clearTimeout(timer);
  }
  if (r.ok) return (await r.json()) as T;
  let code = `http_${r.status}`;
  try {
    code = ((await r.json()) as { error?: string }).error ?? code;
  } catch {
    /* pas de corps JSON */
  }
  // Session expirée ou code révoqué : on reverrouille, la page reviendra à l'écran du code.
  if (r.status === 401 && auth) lock();
  throw new OdError(code, r.status);
}

interface SessionReply {
  token?: string;
  token_exp?: number;
  grant: string;
  grant_exp: number;
}

function keep(r: SessionReply) {
  if (r.token && r.token_exp) {
    token = { v: r.token, exp: r.token_exp };
    write(K_TOKEN, token);
  }
  grant = { v: r.grant, exp: r.grant_exp };
  write(K_GRANT, grant);
}

/** Échange le code d'invitation contre une session. Lève `OdError` (`code_invalide`, `trop_d_essais`…). */
export async function unlock(code: string): Promise<void> {
  keep(await call<SessionReply>('/session', { method: 'POST', body: JSON.stringify({ code }) }, 12_000, false));
  emit();
}

let refreshing: Promise<void> | null = null;
/** Renouvelle l'autorisation d'écoute, une seule requête à la fois. */
export function refreshGrant(): Promise<void> {
  if (!refreshing) {
    refreshing = call<SessionReply>('/grant', { method: 'GET' }, 12_000, true)
      .then(keep)
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

export function grantValid(): boolean {
  return !!grant && grant.exp > now() + 30;
}

/**
 * S'assure que l'autorisation d'écoute a de la marge. Appelée pendant qu'on
 * écoute (et à l'ouverture de l'onglet), jamais entre deux titres : le passage
 * au titre suivant ne doit dépendre d'aucune requête, surtout écran verrouillé.
 */
export function ensureGrant(): void {
  if (!isUnlocked()) return;
  if (!grant || grant.exp - now() < GRANT_MARGIN_S) refreshGrant().catch(() => undefined);
}

/** L'adresse d'écoute d'un titre — composée sur place, sans requête. */
export function audioUrl(id: number): string {
  return `${ONDEMAND_API}/audio/${id}?g=${encodeURIComponent(grant?.v ?? '')}`;
}

// --- catalogue ---------------------------------------------------------------
/** Sans accents, sans ponctuation, en minuscules : « Brésil » se trouve en tapant « bresil ». */
export function flat(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

interface RawCatalogue {
  built_at: string | null;
  art_base: string;
  familles: { id: string; n: number }[];
  tracks: {
    id: number;
    a: string;
    t: string;
    al: string | null;
    f: string;
    l: number;
    art: string | null;
    m: string | null;
    ci?: number;
    co?: number;
    x?: number;
  }[];
}

let catalogue: OdCatalogue | null = null;
let loading: Promise<OdCatalogue> | null = null;

export function cachedCatalogue(): OdCatalogue | null {
  return catalogue;
}

// Les pages qui montrent le catalogue s'abonnent : il change quand un titre demandé arrive.
const catalogueListeners = new Set<() => void>();
export function onCatalogueChange(cb: () => void): () => void {
  catalogueListeners.add(cb);
  return () => catalogueListeners.delete(cb);
}

/** Relit le catalogue (un titre demandé vient d'y entrer) et prévient les pages. */
export async function reloadCatalogue(): Promise<void> {
  const previous = catalogue;
  catalogue = null;
  try {
    await fetchCatalogue();
    catalogueListeners.forEach((cb) => cb());
  } catch {
    catalogue = previous; // on garde ce qu'on avait : la prochaine visite relira
  }
}

export function fetchCatalogue(): Promise<OdCatalogue> {
  if (catalogue) return Promise.resolve(catalogue);
  if (!loading) {
    loading = call<RawCatalogue>('/catalogue', { method: 'GET' }, 30_000, true)
      .then((raw) => {
        const tracks: OdTrack[] = raw.tracks.map((t) => ({
          id: t.id,
          artist: t.a,
          title: t.t,
          album: t.al,
          famille: t.f,
          length: t.l,
          art: t.art ? raw.art_base + t.art : null,
          note: t.m,
          // La famille en fait partie : taper « bresil » ou « jazz » doit trouver quelque chose.
          hay: flat(`${t.a} ${t.t} ${t.al ?? ''} ${t.f}`),
          cueIn: t.ci ?? null,
          cueOut: t.co ?? null,
          mixAt: t.x ?? null,
        }));
        catalogue = {
          builtAt: raw.built_at,
          familles: raw.familles,
          tracks,
          byId: new Map(tracks.map((t) => [t.id, t])),
        };
        return catalogue;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

// --- Marvin ------------------------------------------------------------------
interface PlaylistReply {
  title: string;
  note: string;
  tracks: number[];
}

/** Demande une sélection à Marvin. Compter quelques secondes ; lève `OdError`. */
export async function askMarvin(prompt: string, lang: Lang): Promise<OdPlaylist> {
  const r = await call<PlaylistReply>('/playlist', { method: 'POST', body: JSON.stringify({ prompt, lang }) }, 100_000, true);
  const pl: OdPlaylist = {
    id: Date.now().toString(36),
    title: r.title,
    note: r.note,
    prompt,
    lang,
    tracks: r.tracks,
    at: Date.now(),
  };
  write(K_PLAYLISTS, [pl, ...savedPlaylists()].slice(0, PLAYLISTS_KEPT));
  return pl;
}

export function savedPlaylists(): OdPlaylist[] {
  const l = read<OdPlaylist[]>(K_PLAYLISTS);
  return Array.isArray(l) ? l.filter((p) => p && Array.isArray(p.tracks)) : [];
}

export function forgetPlaylist(id: string) {
  write(
    K_PLAYLISTS,
    savedPlaylists().filter((p) => p.id !== id),
  );
}

// --- titres hors catalogue -----------------------------------------------------
/** Où en est une demande, vu de l'auditeur. */
export type OdRequestState = 'attente' | 'preparation' | 'disponible' | 'refusee';

/** Un résultat de la recherche hors catalogue. `offer` se renvoie tel quel pour demander le titre. */
export interface OdOffer {
  offer: string;
  title: string;
  artist: string;
  album: string | null;
  length: number;
  /** Déjà au catalogue (`disponible`) ou déjà demandé ; `null` = on peut le demander. */
  etat: OdRequestState | null;
  trackId: number | null;
}

export interface OdRequest {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  length: number;
  /** Secondes depuis 1970. */
  at: number;
  etat: OdRequestState;
  trackId: number | null;
}

interface RawOffer {
  offer: string;
  title: string;
  artist: string;
  album: string | null;
  length: number;
  etat: OdRequestState | null;
  track_id: number | null;
}
interface RawRequest {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  length: number;
  at: number;
  etat: OdRequestState;
  track_id: number | null;
}

/** Cherche un titre hors du catalogue. Lève `OdError` (`trop_de_recherches`, `recherche_indisponible`…). */
export async function searchOutside(q: string): Promise<OdOffer[]> {
  const r = await call<{ results: RawOffer[] }>('/request/search', { method: 'POST', body: JSON.stringify({ q }) }, 20_000, true);
  return r.results.map(({ track_id, ...o }) => ({ ...o, trackId: track_id }));
}

/** Demande un titre trouvé par `searchOutside`. Rend où en est la demande. */
export async function requestTitle(offer: string): Promise<{ etat: OdRequestState; trackId: number | null }> {
  const r = await call<{ etat: OdRequestState; track_id: number | null }>(
    '/request',
    { method: 'POST', body: JSON.stringify({ offer }) },
    15_000,
    true,
  );
  return { etat: r.etat, trackId: r.track_id };
}

/** Les demandes de ce code, les plus récentes d'abord, et ce qu'il reste à demander aujourd'hui. */
export async function fetchRequests(): Promise<{ requests: OdRequest[]; left: number }> {
  const r = await call<{ requests: RawRequest[]; reste: number }>('/requests', { method: 'GET' }, 12_000, true);
  return { requests: r.requests.map(({ track_id, ...d }) => ({ ...d, trackId: track_id })), left: r.reste };
}
