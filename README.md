# COMMON / 2046 — Ultimate P2P Edition v4.0

> **Défi AXOPEN — Nuit de l’Info 2026 : « Débranchez le serveur ! »**
> Thèmes : **Peer-2-Peer, Éco-conception**
> Musée distribué : les archives vivent dans les navigateurs, se répliquent entre pairs et
> continuent de circuler quand le serveur est coupé.

![Salon](docs/screenshot-salon-hote.png)

**Documentation** : [Architecture](docs/ARCHITECTURE.md) ·
[Interface messagerie](docs/UI-WHATSAPP.md) ·
[UI/UX & interactions](docs/UI-MOMENTS.md) ·
[Impact & limites](docs/IMPACT.md) ·
[Conformité AXOPEN](docs/AXOPEN-COMPLIANCE.md) ·
[Guide de démo jury](docs/JURY-DEMO.md) ·
[Rapport de tests](docs/TEST-REPORT.md) ·
[Déploiement HTTPS](docs/HTTPS.md)

---

## 1. Ce que fait le projet

Le défi autorise un backend minimal. Ici il est réduit à son strict minimum : servir les
fichiers statiques, tenir une liste de salons **en mémoire** et relayer des offres SDP.

Il **ne stocke aucune archive, n’a aucune base de données, ne voit jamais un octet de
fichier**. Coupez-le : les `RTCPeerConnection` déjà établies continuent d’échanger des
données, et la réplication se poursuit.

Tout le reste — identité cryptographique, signatures, découpage, hachage, stockage local,
réplication, réparation, routage multi-sauts, transferts, PWA hors-ligne — s’exécute dans
l’onglet (`public/js/`).

| Contrainte | Réponse dans le code |
| --- | --- |
| Backend minimal | `server/index.js` : 468 lignes effectives, zéro dépendance, HTTP statique + WebSocket écrit à la main |
| Aucune archive via le backend | Messages binaires uniquement sur les DataChannels ; le serveur ne relaie que des SDP |
| Pas de base centralisée | IndexedDB locale (`public/js/net/store.js`) |
| Logique distribuée dans le navigateur | `public/js/core/*` + `public/js/net/*` |
| Une seule commande `npm start` | `npm start` → `prestart` (métriques) → serveur `:2046` |
| Multi-plateforme | API web standards : Windows, macOS, Linux, Android, iOS, tablettes |
| Lisibilité | descriptions à **≥ 7:1** (AAA), surfaces opaques, test automatique de contraste |
| Statistiques réelles | `getStats()`, pings, accusés de réception, IndexedDB — jamais de valeur inventée |

### Les trois preuves demandées par AXOPEN

1. **Temps & code** — backend = 5 % du projet, sans base, sans ORM, sans CRUD, 0 dépendance.
   Mesure automatique : `npm run metrics` → `public/impact.json` → écran `#/impact`.
2. **Facture** — aucun montant inventé ; l’argument est structurel (aucun stockage, aucun
   egress d’archive, coût marginal nul côté serveur) et **mesuré** : ~87 SDP relayés à
   ~1 073 octets chacun, **0 octet d’archive**, pour 449 Ko échangés entre navigateurs.
3. **Pouvoir & limites** — données locales, signatures, aucun compte ; et les limites
   assumées : modération impossible globalement, persistance dépendante des pairs, Sybil
   non résolu, IP visible. Détail : [`docs/IMPACT.md`](docs/IMPACT.md).

---

## 2. Démarrage

```bash
npm start
# → http://localhost:2046
```

Aucune installation : **zéro dépendance** (`dependencies` et `devDependencies` sont vides).
Node ≥ 20 requis (testé sur Node 26.13.1).

### Démo à deux navigateurs sur la même machine

L’accueil est la route `#/salon`, une interface de messagerie (détails :
[`docs/UI-WHATSAPP.md`](docs/UI-WHATSAPP.md)). Le bouton **Inviter** propose deux choix :

- **Créer** : un code à **6 chiffres** (ex. `482 913`) et **un seul QR code** (un lien
  `…/#/salon?code=482913`, lisible aussi par l’appareil photo du téléphone) ;
- **Rejoindre** : taper les 6 chiffres (connexion dès le 6ᵉ chiffre, sans bouton), ou
  **Scanner le QR code** (scanner plein écran, caméra arrière).

Aucune validation : l’arrivant voit « Bienvenue : vous êtes connecté avec … », les autres
voient « … a rejoint le salon ». La connexion obtenue est un DataChannel WebRTC direct.

### Hébergement statique (Cloudflare Pages, GitHub Pages…)

Le dossier `public/` suffit : **aucun serveur COMMON**. Sans `/api/health`, l’application
passe d’elle-même en mode *tracker* : les appareils d’un même code se trouvent via des
trackers WebTorrent publics (`public/js/net/tracker.js`), qui ne relaient que des offres
SDP de quelques centaines d’octets ; tout le reste passe en P2P. Des serveurs STUN publics
sont ajoutés hors réseau local pour traverser les box/4G.

Cloudflare Pages : *Framework preset* `None`, *Build command* vide, *Build output
directory* `public`. Chaque `git push` redéploie.

Limite : derrière un NAT très restrictif (certains réseaux d’entreprise), il faut un
serveur TURN (Réglages → ICE). Les trackers publics sont des services tiers gratuits, sans
garantie de disponibilité.

En local, `npm start` garde le serveur de signalisation maison (`/ws`) ; le mode « sans
serveur du tout » (offre/réponse par QR) reste dans *Démonstration → Poignée de main QR
sans serveur*.

### Démo téléphone / tablette sur le même Wi‑Fi

```bash
npm run start:lan     # bind 0.0.0.0
# puis http://<IP-LAN>:2046 sur le téléphone
```

L’IP LAN est affichée au démarrage et par `GET /api/config`. `127.0.0.1` ne désigne que
l’ordinateur local : c’est la cause n°1 des invitations « qui ne marchent pas ». HTTPS
recommandé pour la caméra : [`docs/HTTPS.md`](docs/HTTPS.md).

### Tests

```bash
npm test          # 36 tests (29 logique + 5 serveur + 2 contraste)
npm run test:e2e  # 15 scénarios navigateur réels (Chrome/Edge, CDP, sans dépendance)
npm run metrics   # régénère public/impact.json
```

Résultats détaillés et limites : [`docs/TEST-REPORT.md`](docs/TEST-REPORT.md).

---

## 3. Interface

| Vue | Contenu |
| --- | --- |
| **Salon** (accueil, `#/salon`) | code du salon + QR, participants, conversation : arrivées/départs et fichiers en bulles, partage par bouton ou glisser-déposer |
| **Archives** | dépôt de fichiers, notes, santé de réplication, aperçu sûr, détails signés |
| **Réseau** | salon, topologie live, voisins (RTT, direct/relais, score), modes Green P2P |
| **Transferts** | progression réelle, débit mesuré, sources, file hors-ligne |
| **Sécurité** | identité, empreinte, filtre de messages, admission, blocages, signalements |
| **P2P LAB** | mesures live + 8 tests interactifs + journal + ressources |
| **Impact** | preuves de code, signalisation relayée vs octets P2P, limites assumées |
| **Réglages** | étiquette, taille max, ICE/STUN/TURN, stockage, PWA, périmètre |

---

## 4. Les huit solutions

### 1. Poignée de main QR sans serveur
`net/invite.js`, `net/mesh.js`, `ui/qr.js`

- Invitation = SDP + candidats ICE complet, compressé (`deflate-raw`) → `C4z.<base64url>`.
- QR affiché (`vendor/qrcode.js`), **fragments** `C4P|i|n|…` (≤ 900 caractères/QR) avec
  carrousel, **copier/coller** en plan B.
- Scan `BarcodeDetector` si présent, sinon `jsQR` sur la caméra, sinon collage.
- `acceptInvite()` produit la réponse, `completeInvite()` l’applique : **zéro appel serveur**.
- Le modal explique les exigences réseau : HTTPS/localhost, IP LAN, STUN/TURN.

### 2. Réseau auto-cicatrisant
`core/routing.js`, `net/mesh.js`

- Heartbeat par mode (4–15 s), silence > 3 × heartbeat → pair mort.
- Routage multi-sauts borné : TTL ≤ 5, cache anti-boucle, fanout 2–4, exclusion de l’origine.
- **Signalisation décentralisée** : SDP signés relayés par les DataChannels (`relaySignal`).
- Après une perte : accusés purgés, santé recalculée, réplication relancée, reconnexion.

### 3. Réplication intelligente
`core/replication.js`, `net/transfer.js`

- Chunks + manifeste signé dans IndexedDB ; cible **3 replicas sur pairs distincts**.
- Confirmation uniquement sur `replica-ack {chunks[], hashOk}` ; réparation via
  `replica-push → chunk-req → chunk-res`.

### 4. Maillage adaptatif
`core/mesh.js`, `net/peer.js`

- Score = latence mesurée + qualité `getStats()` + disponibilité, pénalité relais.
- Degré borné (2/4/6), sélection par buckets, élagage des voisins les plus faibles.
- `candidateType` → distinction **direct vs TURN relayé**, comptée dans le LAB.

### 5. Transfert intelligent
`net/transfer.js`, `net/frame.js`, `core/chunking.js`

- Texte, images, PDF, vidéo, audio, binaires ; limite locale configurable (48 Mo par défaut).
- Chunks 32/64/128 Ko, **SHA-256 par chunk + global**, identifiant = empreinte du fichier.
- Vérification avant stockage, reprise au chunk, répartition multi-sources,
  **backpressure** `bufferedAmount`, progression et débit réels.

### 6. Confiance et sécurité
`core/crypto.js`, `core/protocol.js`

- Identité **ECDSA P-256** locale, manifestes signés, `MessageGuard` complet (version, forme,
  fraîcheur ± 5 min, taille 96 Ko, TTL, déduplication, bucket 60/12 s, signature).
- Blocage, signalement, admission contrôlée, aperçu MIME restreint (SVG/HTML jamais rendus).
- **Sybil non résolu** — affirmé dans l’interface, pas caché.

### 7. Green P2P
`core/eco.js`

| | Eco | Balanced | Performance |
| --- | --- | --- | --- |
| Voisins max | 2 | 4 | 6 |
| Transferts simultanés | 1 | 2 | 3 |
| Chunk | 32 Ko | 64 Ko | 128 Ko |
| Buffer haut | 256 Ko | 1 Mo | 4 Mo |
| Heartbeat | 15 s | 8 s | 4 s |

Ces réglages changent des ressources **mesurables** (octets, connexions, chunks, quota).
**Aucun chiffre d’économie d’énergie ou de CO₂ n’est affiché.**

### 8. Offline first
`sw.js`, `net/store.js`, `core/conflict.js`

- PWA installable, Service Worker (code en *network-first*, cache en secours).
- Archives consultables hors ligne, opérations en attente rejouées à la reconnexion.
- Enregistrements versionnés + résolution déterministe : `version → updatedAt → author → id`.

---

## 5. P2P LAB

`#/lab` — tout est mesuré en direct.

- Topologie interactive (liens directs, relayés, vus par un pair), clic pour inspecter.
- Pairs, RTT, débit entrant/sortant, direct vs relais, santé de réplication, état du serveur
  (latence HTTP + uptime réels), consommation de ressources (octets, chunks, quota IDB).
- 8 tests : DataChannel réel · coupure de la signalisation · panne d’un pair · rejet d’un
  chunk corrompu · reprise de transfert · trois replicas · persistance hors-ligne · latence.
- Un test échoue **explicitement** si le prérequis manque : aucun « passé » à vide.

---

## 6. Structure

```
server/index.js            HTTP statique + WebSocket (RFC 6455) + relais SDP en mémoire
public/
  index.html  css/app.css  sw.js  manifest.webmanifest
  impact.json              métriques générées (npm run metrics)
  vendor/                  qrcode-generator, jsQR (MIT)
  js/core/                 logique pure testée sous Node
    util  crypto  protocol  chunking  conflict  replication  routing  mesh  eco
  js/net/                  navigateur : WebRTC, IndexedDB, transferts, signalisation
    peer  frame  signaling  invite  store  mesh  transfer
  js/ui/                   routage, vues, topologie, QR, LAB, impact
  js/main.js
scripts/metrics.js         comptage de code (préstart)
tests/
  core.test.js             28 tests de logique
  server.test.js           5 tests d’intégration
  e2e/run-e2e.js           15 scénarios navigateur (CDP, sans dépendance)
docs/
  ARCHITECTURE.md  AXOPEN-COMPLIANCE.md  IMPACT.md  JURY-DEMO.md
  TEST-REPORT.md   HTTPS.md  UI-WHATSAPP.md  screenshot-*.png
```

---

## 7. Prérequis navigateurs

| Plateforme | Navigateurs |
| --- | --- |
| Windows / macOS / Linux | Chrome, Edge, Firefox, Safari |
| Android | Chrome, Firefox, Samsung Internet |
| iOS / iPadOS | Safari 15+, Chrome iOS (WebKit) |
| Tablettes | idem, interface tactile (cibles ≥ 40 px) |

WebRTC, Web Crypto et les Service Workers exigent un **contexte sécurisé** : `localhost`,
`127.0.0.1` ou HTTPS. En HTTP sur IP LAN, Chrome tolère parfois WebRTC mais pas la caméra ;
Safari refuse.

**Hébergement statique** : `public/` fonctionne seul (mode QR, sans salon). Le relais SDP
nécessite un petit processus Node.

---

## 8. Déploiement HTTPS

Résumé — procédure complète et dépannage dans [`docs/HTTPS.md`](docs/HTTPS.md).

### Caddy

```caddyfile
common2046.example.org {
    reverse_proxy 127.0.0.1:2046
}
```

### nginx (le WebSocket est indispensable au salon)

```nginx
location / {
  proxy_pass http://127.0.0.1:2046;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
}
```

### TURN (NAT restrictifs)

`docker run -d --network=host coturn/coturn -n --lt-cred-mech --user=… --realm=…`, puis
Réglages → Connectivité ICE. Les liens relayés passent en jaune et sont comptés à part.

---

## 9. Outillage agent — plugin `djosibug`

Le plugin [djosibug](https://github.com/jawherberez/djosibug) (v0.2.1, MIT) est vendorisé dans
`plugins/djosibug/` et déclaré dans `.agents/plugins/marketplace.json`. Il fournit les skills
utilisés pour construire cette interface : `prototype/UI.md` (trois variantes structurelles
sur une route existante, `?variant=`, on garde la gagnante), `code-review`,
`systematic-debugging`, `verification-before-completion`, `tdd`.

Il ne s’agit pas d’une dépendance applicative : le dossier vit hors de `public/`, n’est
jamais servi au navigateur et n’entre pas dans les métriques. Détail des règles et de la
méthode : [`AGENTS.md`](AGENTS.md).

Côté interface, trois interactions viennent de la galerie [UI Moments](https://github.com/guanmo-ai/ui-moments)
(观默, MIT) — maintien pour confirmer, houle de progression, confirmation de copie —
réécrites en CSS/JS natif, sans dépendance ni asset importé : [`docs/UI-MOMENTS.md`](docs/UI-MOMENTS.md).

## 10. Licence

Code du projet sous **MIT** (`LICENSE`), conforme à l’exigence de licence libre de la Nuit.
`qrcode-generator` (Kazuhiko Arase) et `jsQR` (Cosmo Wolfe) : MIT, vendorisés. Aucune police,
image ou service distant.

## 11. Limites assumées

- Pas de protection complète contre les attaques **Sybil** ; réputation locale seulement.
- Pas de garantie de **persistance** : sans pair en ligne, la donnée disparaît.
- Pas d’**anonymat réseau** : ICE expose les IP aux pairs.
- Aucune **métrique énergétique** : nous mesurons des octets, pas des joules.
- Aucune **modération globale** : blocage et signalement sont locaux.
- La **clé privée** est dans `localStorage` non chiffré (identité de démonstration).
- Le contraste est garanti par calcul (tokens + surfaces opaques), pas par un audit aXe
  complet : la structure ARIA et les cibles tactiles n’ont pas été auditées outillées.

Détail complet et justification : [`docs/IMPACT.md`](docs/IMPACT.md) §3.
