# Matrice de conformité — AXOPEN « Débranchez le serveur ! »

Source des exigences : page officielle du défi
<https://www.nuitdelinfo.com/defis/01a1ef0c-f62a-700e-ba82-d70f0da6c70f>, consultée le
**4 décembre 2026**. Les sections « Éléments attendus » et « Lot » étaient **fermées ou non
publiées** à cette date : la conformité ci-dessous est donc évaluée sur le texte public du
défi et sur le cahier des charges du projet.

Statuts : **Fait** (implémenté *et* vérifié) · **Partiel** (implémenté, non vérifié en
conditions réelles) · **Écart** (non fait) · **Non vérifiable** (hors de portée).

---

## A. Exigences officielles du défi

| # | Exigence (texte officiel) | Statut | Preuve / remarque |
| --- | --- | --- | --- |
| A1 | « l’échange d’informations entre utilisateurs se fait en pair-à-pair » | **Fait** | DataChannels WebRTC ; E2E : 333 Ko répliqués sur 3 pairs avec `3/3` replicas confirmés. |
| A2 | « les informations […] circulent directement entre leurs navigateurs, sans transiter par votre serveur » | **Fait** | Le serveur ne relaie que des SDP (`/ws`), jamais d’octets d’archive : `#/impact` compare les deux compteurs en direct ; E2E « serverless QR » transfère 6 chunks avec **aucun** client de signalisation. |
| A3 | « Vous avez le droit d’avoir un back-end, mais gardez-le au minimum possible (authentification, persistance, données de référence…) » | **Fait** | Backend plus restrictif encore que l’autorisation : 468 lignes effectives, 0 dépendance, 0 base, 0 stockage, pas d’authentification (identités locales). |
| A4 | « votre application doit intégrer une vraie partie collaborative » | **Fait** | Publication, annonce, réplication, réparation, reprise de transfert, consultation hors ligne. Pas une simulation : tout passe par de vrais `RTCPeerConnection`. |
| A5 | « Montrez-nous combien de temps et de code vous avez économisé » | **Fait** | `docs/IMPACT.md` §1 + écran `#/impact` : mesures automatiques (`npm run metrics`). Nous refusons d’inventer des heures ; la preuve est la taille et la nature du backend. |
| A6 | « Montrez-nous ce que la partie P2P retire de votre facture […] visez un coût d’hébergement nul ou quasi nul » | **Fait** | `docs/IMPACT.md` §2 : argument structurel (aucune base, aucun egress d’archive, coût marginal nul) + mesure réelle : 75 SDP relayés (~850 o chacun) et **0 octet d’archive** pour 449 Ko échangés entre pairs. Aucun prix inventé. |
| A7 | « Montrez-nous en quoi votre application redonne du pouvoir à ses utilisateurs » | **Fait** | `docs/IMPACT.md` §3 + `#/impact` : données locales, signatures, aucun compte, suppression locale. |
| A8 | « montrez-en les limites (modération, persistance des données, confiance entre pairs) » | **Fait** | `docs/IMPACT.md` §3 (tableau complet), `#/impact`, `#/security` (Sybil explicitement non résolu). |
| A9 | Outils suggérés : « stockage local du navigateur (IndexedDB, OPFS) » | **Fait** | IndexedDB (`archives`, `chunks`, `acks`, `pending`, `kv`). OPFS non nécessaire (accès aléatoire par chunk). |
| A10 | Thème **Peer-2-Peer** | **Fait** | 8 mécanismes P2P (voir §B). |
| A11 | Thème **Éco-conception** | **Partiel** | Modes Eco/Balanced/Performance + mesures réelles de ressources. Limite assumée : aucune mesure énergétique, donc aucun chiffre d’économie affiché. |
| A12 | « L’application devra être en ligne à la fin de la Nuit pour être évaluée » | **Fait par l’équipe (Cloudflare Pages, 4 déc.)** — mode statique + trackers WebTorrent publics pour se trouver. Ancienne note : | Je n’ai déployé sur aucun hébergeur (pas d’autorisation, pas de compte). `docs/HTTPS.md` fournit les procédures prêtes à l’emploi. **À faire par l’équipe avant le rendu.** |
| A13 | « Votre production devra être sous licence libre » | **Fait** | `LICENSE` MIT + vendor MIT ; `package.json` `"license": "MIT"`. |
| A14 | « ressources libres de droit » | **Fait** | Aucune police, image ou service distant ; seules deux bibliothèques MIT vendorisées. |
| A15 | « Répondez au sujet national de la Nuit de l’Info » | **Non vérifiable** | Le sujet national 2026 n’est pas publié sur les pages consultées. L’application livrée est un musée distribué (COMMON / 2046) conformément au cahier des charges fourni. Si le sujet national impose un autre domaine, seule la couche de contenu change : le socle P2P est générique. |
| A16 | « Éléments attendus » du défi (checklist précise) | **Non vérifiable** | Section fermée / non publiée lors de la consultation (« Le dépôt des rendus est clos »). La checklist du cahier des charges projet a été utilisée à la place. |

---

## B. Les huit solutions demandées

| # | Solution | Statut | Détail vérifiable |
| --- | --- | --- | --- |
| B1 | Poignée de main QR sans serveur | **Fait** | Offre SDP + ICE compressée (`C4z.`), QR multi-fragments (`C4P\|i\|n`), copier/coller, scan `BarcodeDetector`/`jsQR`. E2E : canal ouvert **sans aucun client de signalisation**, 6 chunks transférés. |
| B2 | Réseau auto-cicatrisant | **Partiel** | Heartbeat, détection de silence, purge des accusés, réplication de secours, signalisation relayée par le maillage. Vérifié : panne de pair (E2E), reprise après coupure serveur (E2E). **Non vérifié en conditions réelles** : chaîne multi-sauts à 3 sauts (couvert par tests unitaires `routing`). |
| B3 | Moteur de réplication intelligent | **Fait** | Cible 3 replicas distincts, accusés + hash, réparation automatique, santé réelle. E2E : `3/3` confirmés sur 3 pairs ; LAB affiche les détenteurs. |
| B4 | Maillage adaptatif | **Partiel** | Score latence/qualité/disponibilité, degré borné, buckets de diversité, élagage, `getStats()` direct vs `relay`. **Non observé** : élagage sous pression (3 pairs < limite 4) et connexion TURN réelle (aucun TURN configuré). |
| B5 | Transfert de fichiers intelligent | **Partiel** | Chunks, SHA-256 par chunk + global, reprise au chunk (E2E), multi-sources (code + répartition), backpressure `bufferedAmount`. **Non mesuré** : débit sous saturation mémoire, téléchargement simultané depuis 2+ détenteurs dans une même session. |
| B6 | Confiance et sécurité | **Partiel** | ECDSA P-256 locale, manifestes signés, filtre complet (taille, TTL, fraîcheur, dédup, débit, signature), blocage/signalement, admission, MIME d’aperçu restreint (SVG/HTML jamais rendus). Vérifié : rejet d’un chunk corrompu (E2E) et d’un message forgé (E2E). **Non testé** : mode admission en conditions réelles, audit XSS externe. |
| B7 | Green P2P | **Fait** | 3 modes agissant sur degré/concurrence/chunk/buffers/heartbeat, mesures réelles de bande passante, aucune statistique énergétique inventée (mention explicite dans l’UI). |
| B8 | Offline first | **Partiel** | PWA, Service Worker (coquille précachée, code en network-first), IndexedDB, consultation locale, file d’opérations, versions + résolution déterministe. Vérifié : round-trip IndexedDB + SW contrôlé (E2E). **Non vérifié** : coupure réseau réelle via DevTools et rejeu d’une file `pending` complète. |

---

## C. P2P LAB, design, tests

| # | Élément | Statut | Détail |
| --- | --- | --- | --- |
| C1 | Topologie live, pairs, latence, débit, direct/relais, réplication, serveur | **Fait** | `#/lab` ; 8/8 tests exécutés en direct dans un onglet réel lors de la session de validation. |
| C2 | Tests de panne / corruption / persistance (mesures réelles) | **Fait** | Aucun test ne passe sans observation ; les prérequis manquants produisent un échec explicite. |
| C3 | Identité visuelle COMMON / 2046 préservée | **Fait** | Noir végétal, vert signal, typographie mono, grille, coins arrondis. |
| C4 | Responsive, tactile, accessibilité | **Partiel** | Vérifié en 390×844 (aucun débordement, menu hamburger). **Contraste désormais mesuré** : descriptions à ≥ 7:1 (AAA), métadonnées ≥ 4,5:1, surfaces opaques — verrouillé par `tests/contrast.test.js` (2 tests). Focus visible, `skip-link`, piège de focus, `aria-*`, `prefers-reduced-motion`. **Aucun audit aXe/Lighthouse** exécuté, **aucun test sur appareil iOS/Android réel**. |
| C5 | Une seule commande `npm start` | **Fait** | `npm start` → `prestart` (métriques) → serveur sur `:2046`. |
| C6 | Suite de tests automatisée | **Fait** | `npm test` : 35 tests (logique + serveur + **contraste WCAG calculé**). `npm run test:e2e` : 12 scénarios navigateur réels. Voir `docs/TEST-REPORT.md`. |
| C7 | Documentation (installation, HTTPS, architecture, jury) | **Fait** | `README.md`, `docs/HTTPS.md`, `docs/ARCHITECTURE.md`, `docs/JURY-DEMO.md`, `docs/TEST-REPORT.md`. |

---

## D. Écarts à traiter par l’équipe avant le rendu

1. **Mettre l’application en ligne en HTTPS** (exigence A12). Procédure : `docs/HTTPS.md`.
   Un hébergement statique suffit pour l’interface et le mode QR ; le relais SDP nécessite
   un petit processus Node (VPS, Render, Fly, Railway…).
2. **TURN** si la démo se fait depuis deux réseaux différents (NAT restrictif) :
   `docs/HTTPS.md` §4.
3. **Sujet national** (A15) : si le thème national diffère, remplacer le contenu des
   archives (couche `TransferEngine.publishFile` + libellés) ; le socle reste identique.
4. **Rendu** : la checklist exacte (« Éléments attendus ») n’était pas consultable ; vérifier
   sur le portail de la Nuit le format attendu (URL, dépôt, vidéo…).

---

## E. Ce que nous ne prétendons pas

- Pas de protection complète contre les attaques **Sybil** ; réputation locale uniquement.
- Pas de garantie de **persistance** : si tous les pairs ferment, la donnée disparaît.
- Pas d’**anonymat réseau** : ICE expose les adresses IP aux pairs.
- Pas de **mesure énergétique** ; aucun chiffre de CO₂ ou de kWh.
- Pas de **modération globale** : aucune autorité centrale ne peut retirer un contenu.
- Pas de **preuve de stockage** : un pair peut annoncer une archive puis la supprimer.
