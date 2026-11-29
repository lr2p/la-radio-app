// L'écoute à la demande : le client du service `app-api` (voir config.ts).
//
// Trois choses vivent dans le stockage local, et rien d'autre :
//   lra.od.token      le jeton de session (30 jours) rendu en échange du code ;
//   lra.od.grant      l'autorisation d'écoute (6 heures), renouvelée en silence ;
//   lra.od.playlists  les dernières sélections de Marvin, pour les réécouter.
// Le code d'invitation lui-même n'est JAMAIS gardé.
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
  tracks: { id: number; a: string; t: string; al: string | null; f: string; l: number; art: string | null; m: string | null }[];
}

let catalogue: OdCatalogue | null = null;
let loading: Promise<OdCatalogue> | null = null;

export function cachedCatalogue(): OdCatalogue | null {
  return catalogue;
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
