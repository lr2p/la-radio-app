# Handoff — l'app La Radio AI (19/09/2026)

> À lire avant de reprendre. Le README dit comment ça marche ; ce document dit **où on en
> est**, **ce qui n'est pas prouvé**, **par quoi continuer** et **comment revenir en arrière**.

## Où on en est

| Brique | État | Vérifié comment |
|---|---|---|
| Podcasts AzuraCast (16, FR + EN, 596 épisodes) | **en production** | `GET /api/station/1/public/podcasts`, flux RSS lus, MP3 publics en 206 + CORS |
| `podcasts-sync.py` + cron VPS 15 min | **déployé** (`/opt/la-radio/bin/`, `/etc/cron.d/la-radio-podcasts-sync`) | deux passages réels : 400 + 196 ajouts, 596 retitrages, 0 fichier absent |
| L'app (PWA) | **construite et testée en local** (Chrome headless mobile, toutes les pages, lecture d'un épisode, direct EN) | `npm run build` + `vite preview` + Playwright |
| Publication GitHub Pages | **en ligne** : https://lr2p.github.io/la-radio-app/ (dépôt public `lr2p/la-radio-app`, workflow `deploy.yml`, Pages en mode Actions) | walkthrough Playwright sur l'URL publiée : 16 podcasts, 30 épisodes, lecture, service worker enregistré, zéro erreur console |
| Android (Capacitor) | **APK de test fabriqué dans le nuage** : workflow `android.yml` (Actions → android → Run workflow), artefact `la-radio-ai-debug-apk` | run réussi le 19/09, APK produit ; **pas encore installé sur un téléphone** |
| iOS natif | pas commencé (compte Apple Developer requis) | — |

## L'écoute à la demande (29/11/2026)

| Brique | État | Vérifié comment |
|---|---|---|
| Service `la-radio-ondemand` (VPS) + `https://stream.la-radio.ai/app-api/` | **en production** | curl : code faux 403, 6ᵉ essai 429, catalogue 401/200/304, audio `Range` → 206, autorisation fausse 403, id hors catalogue 404 ; flux de la radio contrôlé avant et après le rechargement de nginx |
| Marvin (sélection sur demande) | **en production** | 4 à 5 s sur `glm-5.3-flash`, 16-17 titres tous au catalogue ; filet OpenAI seul : 5,3 s |
| Onglet « À la demande » de l'app | **construit, testé en local** (Chromium mobile 390 px et 320 px) | Playwright contre le vrai service : code, recherche, lecture, déplacement, suivant automatique, sélection de Marvin, autorisation expirée, session refusée, non-régression direct + podcast |
| Codes d'invitation | console de la radio, page `/dj/ondemand` | créé, listé, relayé depuis le Mac |
| Demander un titre absent (29/11, soir) | **en production** | de bout en bout sur un vrai titre : recherche hors catalogue → demande → accord dans `/dj/ondemand` → téléchargé par le Mac en 24 s → déposé sur l'étagère « App · À la demande » (playlist 80) → au catalogue de l'app 30 s plus tard → lu (`206`). Playwright 390 et 320 px : panneau, « Demander », bande « Vos demandes », lecture |
| Enchaînement « comme la radio » (29/11, soir) | **en production** | Chromium, vrais titres : le suivant entre 4 s avant la fin, le sortant se fond jusqu'à 0, aucun instant muet ; deux enchaînements de suite (voies inversées) ; pause en plein recouvrement ; fin brutale (le suivant part de la voie déjà chargée en 0,3 s) ; refus simulé de la seconde voie → enchaînement simple ; direct et podcast toujours sur une seule voie |

**Pas prouvé :** l'enchaînement des titres **écran verrouillé sur un vrai iPhone**. Tout est
fait pour qu'il ne dépende d'aucune requête (l'adresse du titre suivant se compose sur
place), mais seul un téléphone le dira — même réserve que pour le reste de l'app.

**Enchaînement :** deux voies audio dans `PlayerContext.tsx` (`audio` qu'on pilote, `spare`
qui charge le suivant) ; elles échangent leurs rôles à chaque titre. Les écouteurs sont posés
sur les deux et ne retiennent que la voie pilotée (`mine`). **Pas prouvé sur iPhone** : iOS
ignore `volume` (donc 1 s de recouvrement sans fondu) et peut refuser de démarrer une seconde
voie écran verrouillé — la voie est « amorcée » par 50 ms de silence au premier toucher, et
en cas de refus on retombe sur l'enchaînement d'avant. À écouter sur un téléphone.

**Demander un titre absent :** sous la recherche, « Chercher … hors catalogue » interroge
YouTube Music côté service, l'auditeur choisit la ligne et la demande. **Rien n'est
téléchargé sans l'accord de Leeroy** (console, page `/dj/ondemand`, panneau « Titres
demandés » ; un message Telegram le prévient). Le téléchargement se fait sur le Mac, donc
seulement quand il est éveillé. Le titre accepté n'entre pas dans la rotation de la radio.
Plafonds : 5 demandes par code et par jour, 20 recherches par heure.

**À savoir :** le code d'invitation réduit l'exposition, il ne crée pas le droit de proposer
des titres du commerce à la demande. La session vit sur l'origine `lr2p.github.io` : le jour
où l'app passe sur `app.la-radio.ai`, chacun retape son code (ils sont réutilisables).
Détail du service : `la-radio-magazine/ARCHITECTURE.md`, « L'écoute à la demande de l'app ».

## ⬅️ Par quoi reprendre

1. **Ouvrir https://lr2p.github.io/la-radio-app/ sur un téléphone** et l'installer (iPhone :
   Partager → « Sur l'écran d'accueil » ; Android : menu → « Installer l'application »).
   Chaque push sur `main` republie ; le workflow tourne aussi chaque matin (06:20 UTC) pour
   rafraîchir les vidéos — il committe `data/videos.json` : faire `git pull --rebase` avant
   de pousser.
2. **Installer sur un téléphone** et écouter : direct FR, direct EN, un épisode, écran
   verrouillé (Media Session), reprise d'un épisode. C'est la seule vérification qui compte
   et elle n'a pas été faite — le Mac n'a pas de téléphone.
3. **Un domaine** : `app.la-radio.ai` en CNAME vers `lr2p.github.io`, fichier `public/CNAME`,
   et `VITE_BASE=/` dans le workflow.
4. **Soumettre les flux** (Apple Podcasts Connect, Spotify for Podcasters, Deezer) : les
   URL sont `https://stream.la-radio.ai/public/1/podcast/<id>/feed`, liste par l'API
   publique. Apple exige une catégorie iTunes : le champ `categories` du podcast est vide,
   à poser via `PUT /station/1/podcast/<id>` (`"categories": ["News", "Music|Music History"]`)
   — à tester, le format n'a pas été vérifié.
5. **Android, tester l'APK** : Actions → `android` → Run workflow → télécharger l'artefact
   `la-radio-ai-debug-apk` → l'installer sur un téléphone Android (« sources inconnues »).
   Le projet natif est `android/` (Capacitor 8, `appId` `ai.laradio.app`, icônes générées
   par `@capacitor/assets` depuis `assets/`). Pour le Play Store : un keystore en secret
   GitHub, `assembleRelease`/`bundleRelease` signé, et un compte Google Play (25 $).
6. **iOS natif**, quand un compte Apple Developer existe (99 $/an) : `npm i @capacitor/ios`,
   `npx cap add ios`, et un workflow sur `macos-latest` (Xcode inclus) qui signe avec un
   certificat + profil de provisionnement en secrets et pousse sur TestFlight. Rien n'est
   écrit pour iOS ; la PWA tient lieu d'app iPhone d'ici là.

## Ce qui a été décidé, et pourquoi

- **Podcasts de source `playlist`** (AzuraCast 0.23.2) plutôt qu'épisodes uploadés : zéro
  copie de média (le VPS avait 6,8 Go libres), et AzuraCast retire l'épisode si le fichier
  disparaît. Les playlists « Podcast · X » sont `default`, **désactivées**, hors requêtes
  et hors on-demand — le profil de la « Bibliothèque ». Elles ne passent jamais à l'antenne.
- **Tout sur la station 1**, même l'anglais : la page publique de la station 2 est fermée
  (`/api/station/2/public/podcasts` → 404). Le catalogue est commun aux deux antennes.
- **On publie ce qui a été diffusé** (`diffusion-*.jsonl`), pas ce qui a été produit :
  22 productions d'août sur 28 n'étaient jamais passées à l'antenne.
- **Le retitrage vit dans le script**, pas dans l'app : le flux RSS (Apple, Spotify) doit
  lui aussi avoir de vrais titres. L'app garde un formateur de secours (`prettyTitle`).
- **Pas de nowplaying anglais par AzuraCast** : plutôt que d'activer la page publique de
  la station 2 (changement de production non demandé), l'app lit le statut Icecast.
  Si un jour la page publique est ouverte, l'app la préférera d'elle-même.
- **Charlotte News FR** (16 anciens bulletins) n'est pas un podcast : hors catalogue.

## Ce qui n'est pas prouvé

- **iPhone, écran verrouillé.** Une PWA iOS continue l'audio en arrière-plan, mais la
  fiabilité des commandes de l'écran verrouillé varie selon la version d'iOS. À écouter
  en vrai. Le remède définitif est l'app native (point 5).
- **La tâche AzuraCast se déclenche-t-elle seule ?** Elle est planifiée toutes les 10 min
  (`CheckPodcastPlaylistsTask`) mais le premier test n'avait rien produit après 20 min ; le
  script la force donc après chaque ajout (`docker exec azuracast azuracast_cli
  azuracast:sync:task …`). À surveiller dans `/opt/la-radio/state/podcasts-sync.log` : si
  un nouvel épisode n'apparaît qu'au passage suivant, c'est elle qui ne tourne pas.
- **Le recensement YouTube depuis GitHub Actions** : la détection film/Short passe par la
  redirection de `/shorts/<id>` avec un cookie de consentement ; validée depuis le Mac,
  pas depuis un runner. En cas de mur de consentement le script garde la mémoire et
  réessaie le lendemain — l'app ne casse pas.

## Retour arrière

- Couper l'alimentation : `touch /opt/la-radio/state/podcasts-sync.DISABLED`.
- Supprimer les podcasts : `DELETE /api/station/1/podcast/<id>` (16 fois) ; les playlists
  « Podcast · X » : `DELETE /api/station/1/playlist/<id>` — les fichiers restent dans la
  médiathèque et dans leurs playlists d'antenne (le script n'a fait qu'ajouter une adhésion).
- Rejouer de zéro : effacer `/opt/la-radio/state/podcasts-sync.json` et relancer ; le script
  est idempotent (il retrouve podcasts par `link` et playlists par nom).

## Les pièges payés

- `POST /podcasts` exige `explicit` (500 « Column 'explicit' cannot be null » sinon).
- Le titre d'un épisode créé par AzuraCast est le tag `title` du MP3
  (« La_Question_2026-09-05 »), sa description artiste/album/paroles. D'où le retitrage.
- `/api/station/2/…/public/…` répond « Station non trouvée » : ce n'est pas un bug d'URL.
- Les fichiers de Richard et de Hell No mélangent FR et EN dans un même dossier : une
  playlist « par dossier » aurait mélangé les langues, c'est pour ça que la source est
  l'archive de diffusion (nom de playlist → émission + langue), pas les dossiers.
