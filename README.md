# La Radio AI — l'app

L'app d'écoute de **La Radio AI** : le direct des deux antennes (français, anglais), les
podcasts de toutes les émissions telles qu'elles sont passées à l'antenne, les films de
Marvin, et — sur invitation — l'écoute à la demande de tout le catalogue. Une **PWA** : elle s'installe sur iPhone et Android depuis le navigateur, sans store,
et se met à jour toute seule.

> Pour reprendre le chantier, lire **`HANDOFF.md`** d'abord. Ce README dit comment ça
> marche et pourquoi.

## Où ça tourne

| Quoi | Où |
|---|---|
| L'app | GitHub Pages, publiée par `.github/workflows/deploy.yml` à chaque push sur `main` |
| Le direct | AzuraCast, flux publics `stream.la-radio.ai` (FR) et `:8010` / `/listen/airia/` (EN) |
| Les podcasts | AzuraCast, station 1, API publique `/api/station/1/public/podcasts` + flux RSS |
| Leur alimentation | `la-radio-magazine/scripts/vps/podcasts-sync.py`, cron VPS toutes les 15 min |
| L'écoute à la demande | `stream.la-radio.ai/app-api/` — service `ondemand-api.py` du VPS (`la-radio-magazine/scripts/vps/`) |
| Les vidéos | `public/videos.json`, régénéré toutes les 2 h par le workflow (`scripts/videos.mjs`), et dans la minute quand le studio de Marvin sonne le dépôt |

L'app ne possède **aucun secret** et ne parle qu'à des points d'entrée publics : c'est ce
qui permet de la servir en statique et de l'installer chez n'importe qui. **Une exception,
depuis le 29/11/2026 : l'écoute à la demande**, qui s'ouvre avec un code d'invitation (voir
plus bas). L'app n'y gagne toujours aucun secret à elle : elle garde le jeton que le
serveur lui remet en échange du code, jamais le code.

## Comment ça marche

```
   archive d'antenne (VPS)            AzuraCast (VPS)                       l'app (Pages)
 diffusion-*.jsonl ──┐                                                    ┌──────────────┐
 episodes-*.jsonl  ──┤  podcasts-sync.py   playlists cachées « Podcast · X »│ Direct       │
                     └──── 15 min ────────►  ─┬─ (tâche AzuraCast, 10 min)  │ Podcasts ◄───┼── API publique + RSS
                                              └─► podcasts + épisodes       │ Vidéos  ◄────┼── videos.json
                                                   (média non copié)        └──────────────┘
```

* **Le catalogue des émissions vit côté antenne**, dans `SHOWS` de `podcasts-sync.py`
  (titre, langue, description, playlists AzuraCast qui alimentent l'émission). L'app
  retrouve le `slug` dans le champ `link` du podcast et n'a qu'un habillage par slug
  (`src/shows.ts`) — une émission inconnue s'affiche quand même, en violet.
* **Les podcasts sont de source `playlist`** : AzuraCast crée un épisode par média de la
  playlist cachée et le retire si le média disparaît. Rien n'est copié sur le disque.
  Le script ne fait qu'ajouter des adhésions de fichiers (l'union est préservée) et
  retitrer les épisodes depuis l'archive (sujet, extrait, source, date de diffusion).
* **On publie ce qui a été diffusé**, jamais ce qui a seulement été produit.
* **L'antenne anglaise** n'a pas de page publique AzuraCast (`/api/nowplaying/2` = 404) :
  l'app lit le statut Icecast (`:8010/status-json.xsl`, public, CORS) en repli — titre et
  artiste, sans pochette ni « à suivre ».
* **Les vidéos** : flux RSS de la chaîne YouTube (15 dernières) + détection film / Short
  par la redirection de `/shorts/<id>`, mémoire dans `data/videos.json`. Affichés : les
  films de Marvin, reconnus à leur **durée** (≥ 90 s) et publiés depuis le 01/09/2026 —
  beaucoup sortent en 9:16 et YouTube les classe en Shorts, alors que les shorts de
  promotion de Richard durent moins d'une minute. Rien à tenir à jour à la main : une
  nouvelle vidéo entre dans l'app toute seule.
* **L'écoute à la demande** (onglet « À la demande », `src/pages/OnDemand.tsx`,
  `src/pages/Selection.tsx`, `src/lib/ondemand.ts`) : tout le catalogue musical de la radio
  titre par titre (recherche, familles, lecture aléatoire), et **Marvin** qui compose une
  sélection sur une demande écrite. Le catalogue est de la musique sous droits et la
  licence couvre le flux : rien n'y est public.
  - *Entrer* : `POST /app-api/session {code}` → un jeton de session (30 jours) et une
    autorisation d'écoute (6 heures). Les codes se créent et se révoquent dans la console
    de la radio, page `/dj/ondemand`.
  - *Enchaîner comme la radio* (`src/player/PlayerContext.tsx`, 29/11/2026) : le lecteur a
    **deux voies audio**. Vingt secondes avant la fin d'un titre, le suivant se charge sur la
    seconde ; il entre au repère de l'antenne (`mixAt`, sinon 4 s avant `cueOut`, sinon 2 s
    avant la fin) pendant que le titre en cours se fond, puis les deux voies échangent leurs
    rôles. Les repères (`cueIn`, `cueOut`, `mixAt`) viennent du catalogue : ce sont ceux
    d'AzuraCast, posés par `silence_trim`. Sur iOS le volume ne se règle pas : pas de fondu,
    donc 1 s de recouvrement seulement. Si la seconde voie ne peut pas démarrer, rien ne
    casse : le titre finit et le suivant part comme avant.
  - *Demander un titre absent* (`src/components/TitleRequests.tsx`) :
    `POST /app-api/request/search {q}` rend des lignes signées (titre, artiste, album,
    durée), `POST /app-api/request {offer}` dépose la demande, `GET /app-api/requests` dit
    où elle en est (`attente`, `preparation`, `disponible`, `refusee`). L'app ne télécharge
    rien : la demande attend l'accord donné dans la console de la radio, et le titre
    accepté rejoint le catalogue (famille `demandes`).
  - *Écouter* : l'adresse d'un titre est `/app-api/audio/<id>?g=<autorisation>`, composée
    sur place, sans requête. L'autorisation se renouvelle **pendant** l'écoute
    (`ensureGrant`), jamais entre deux titres : écran verrouillé, le passage au suivant ne
    dépend d'aucun appel. Si un titre ne se lit pas (autorisation expirée après une longue
    pause, fichier disparu), le lecteur renouvelle et reprend au même endroit, puis passe
    au suivant, puis s'arrête au bout de trois échecs (`recoverSong` dans
    `PlayerContext.tsx`).
  - *Marvin* : `POST /app-api/playlist {prompt, lang}` → `{title, note, tracks}`, quatre
    à cinq secondes. Les douze dernières sélections restent sur l'appareil
    (`lra.od.playlists`).
  - *Le lecteur* : troisième sorte de piste (`kind: 'song'`) à côté du direct et des
    épisodes — file d'attente, précédent/suivant, écran verrouillé ; ni saut de 15/30 s ni
    vitesse (ce sont des gestes de podcast), pas de reprise mémorisée.
  - Le service worker ne met **rien** de `/app-api/` en cache (aucune règle ne le vise) :
    à garder en tête avant d'ajouter une règle large dans `vite.config.ts`.
* **La publication immédiate** : quand Leeroy colle le lien YouTube d'un film dans le
  panneau Publication du studio de Marvin, le studio sonne ce dépôt
  (`repository_dispatch` de type `video`, `marvin-video/publication.py`) et l'app est à
  jour dans la minute. La vidéo nommée est lue sur sa page `/watch`, sans attendre que le
  flux RSS la voie ; si elle est encore **non répertoriée**, elle n'est pas montrée — c'est
  le passage des deux heures qui la prendra, publique. Les deux heures restent donc le
  filet : la sonnerie n'est jamais indispensable.

## Développer

```bash
npm install
npm run assets     # icônes + pochettes (sharp) depuis brand/logo.png
npm run videos     # public/videos.json depuis YouTube
npm run dev        # http://localhost:5173/la-radio-app/
npm run build      # dist/ (PWA, service worker)
```

`VITE_BASE=/ npm run build` pour servir l'app à la racine d'un domaine (app.la-radio.ai).

## Ce qui n'est pas fait

* Pas d'app iOS native : le Mac n'a pas Xcode et il n'y a pas de compte Apple Developer.
  La PWA tient lieu d'app iPhone. Côté Android, le workflow `android.yml` fabrique un APK
  de test dans le nuage (projet Capacitor dans `android/`) ; la version Play Store reste à
  signer — voir `HANDOFF.md`.
* Pas de notifications.
* Les flux RSS ne sont pas encore soumis à Apple Podcasts / Spotify (voir `HANDOFF.md`).
