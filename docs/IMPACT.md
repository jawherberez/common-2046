# Impact & limites — réponse aux trois preuves demandées par AXOPEN

Le défi « Débranchez le serveur ! » (thèmes : **Peer-2-Peer, Éco-conception**) ne demande pas
seulement une application P2P : il demande de **montrer** trois choses. Voici les mesures
réelles, les arguments structurels, et ce que nous refusons d’inventer.

> Citations du défi (page officielle, consultée le 4 décembre 2026) :
> « Répondez au sujet national de la Nuit de l’Info avec une application dont l’échange
> d’informations entre utilisateurs se fait en pair-à-pair (P2P). »
> « Vous avez le droit d’avoir un back-end, mais gardez-le au minimum possible
> (authentification, persistance, données de référence…). »
> « Montrez-nous combien de temps et de code vous avez économisé par rapport à une
> architecture classique. » · « Montrez-nous ce que la partie P2P retire de votre facture
> d’infrastructure, et visez un coût d’hébergement nul ou quasi nul. » · « Montrez-nous en
> quoi votre application redonne du pouvoir à ses utilisateurs, et montrez-en les limites
> (modération, persistance des données, confiance entre pairs). »

---

## 1. Temps et code économisés

Mesure automatique (`npm run metrics`, exécuté aussi au `npm start`, sortie dans
`public/impact.json` et à l’écran `#/impact`). Lignes **effectives** (hors blancs et
commentaires), 4 décembre 2026 :

| Zone | Lignes | Fichiers |
| --- | ---: | ---: |
| Serveur de signalisation + statique (`server/`) | 468 | 1 |
| Logique distribuée pure (`public/js/core/`) | 986 | 9 |
| WebRTC / IndexedDB / transferts (`public/js/net/`) | 2 182 | 7 |
| Interface, vues, topologie, LAB, impact (`public/js/ui/`) | 2 687 | 8 |
| HTML + CSS | 1 382 | 2 |
| Service Worker + manifeste | 135 | 2 |
| Tests (unitaires + E2E) | 921 | 3 |
| **Total projet** | **8 761** | 32 |
| Vendor QR (MIT, non écrit par nous) | 11 464 | 2 |

- **Backend : 5 % du code** (468 lignes), **0 dépendance** (runtime et dev), **36 % de
  logique P2P pure** exécutée dans le navigateur.
- Ce qui n’existe pas, et n’a donc pas été écrit :
  schéma de base, migrations, ORM, API CRUD, validation serveur métier, files d’attente,
  stockage objet, CDN de fichiers, workers d’expiration, sessions, comptes.
- Le serveur ne contient **aucune** ligne manipulant une archive : il lit des fichiers
  statiques, tient une `Map` de salons, et relaie des SDP.

**Ce que nous ne prétendons pas** : nous n’affichons pas d’« heures de développement
économisées ». C’est une contre-factuelle non mesurable. La seule affirmation vérifiable est
la taille et la nature du code : 468 lignes de backend sans couche de données.

## 2. Facture d’infrastructure

Aucun montant en euros n’est affiché : le prix dépend de l’hébergeur et de la région.
L’argument est **structurel** et vérifiable dans le code :

| Poste classique | Ici |
| --- | --- |
| Serveur applicatif dimensionné par utilisateur | 1 processus Node qui sert des fichiers + relaie du JSON |
| Base de données | aucune (IndexedDB chez les pairs) |
| Stockage objet + egress | aucun : les octets d’archive ne passent jamais par le serveur |
| Cache/CDN de médias | inutile : les médias sont chez les pairs |
| Files/workers/CRON | aucun |

- Le trafic serveur mesuré est **exclusivement de la signalisation** : la page `#/impact`
  affiche `stats.bytesIn/bytesOut` du serveur (WebSocket) et le nombre de SDP relayés.
  Mesure relevée pendant la session de validation : **75 SDP relayés, ~850 octets par SDP,
  0 octet d’archive** — alors que 449 Ko d’archives circulaient entre les navigateurs.
  Le serveur ne voit donc que les numéros de téléphone, jamais la conversation.
- Les deux compteurs n’ont pas la même portée (serveur = cumul depuis son démarrage ;
  P2P = l’onglet courant) : l’écran le dit explicitement au lieu de suggérer un ratio
  trompeur.
- **Coût marginal par utilisateur et par fichier : nul côté serveur.**
- **Défaut assumé** : le coût ne disparaît pas, il se déplace vers la bande passante, le
  stockage et la batterie des utilisateurs. C’est un transfert de charge, pas une
  annulation — un jury d’éco-conception doit l’entendre.
- Le mode **Eco** réduit la contribution demandée à chaque pair (2 voisins, 1 transfert,
  chunks de 32 Ko, heartbeat 15 s). Aucun chiffre d’économie d’énergie n’est calculé : un
  navigateur ne peut pas mesurer des joules de façon fiable.

## 3. Pouvoir rendu aux utilisateurs — et ses limites

### Ce que l’utilisateur gagne

- Ses archives restent dans **son** IndexedDB ; aucune copie chez un opérateur.
- Chaque notice est **signée** (ECDSA P-256) : un pair ne peut pas réécrire l’œuvre d’un
  autre, ni modifier un manifeste sans invalider la signature.
- **Aucun compte, aucun tracking, aucune donnée personnelle** envoyée au serveur.
- Il peut **tout supprimer localement** sans casser la copie des autres pairs.
- Il peut **refuser** : blocage, signalement, et mode d’admission « approuver chaque pair ».

### Limites (exigées par le défi)

| Limite | Réalité dans COMMON / 2046 |
| --- | --- |
| **Modération** | Aucune autorité centrale. Blocage et signalement sont **locaux**. Un contenu illicite ne peut pas être retiré globalement : au mieux, les pairs le bloquent individuellement. |
| **Persistance** | Une archive ne survit que si un pair la garde. Cible : 3 replicas confirmés. Si tous les navigateurs ferment, la donnée disparaît. Pas de garantie de durabilité. |
| **Confiance entre pairs** | Signatures = authenticité de l’auteur, **pas** réputation ni rareté. Les attaques **Sybil** ne sont pas résolues. Pas de preuve de stockage : un pair peut annoncer puis supprimer. |
| **Vie privée réseau** | Les pairs voient l’adresse IP via ICE. Pas d’anonymat, contrairement à un relais centralisé. |
| **Cycle de vie** | Onglet fermé = nœud perdu ; iOS suspend les WebSocket en arrière-plan ; quota IndexedDB limité (variable selon navigateur). |
| **Modération des métadonnées** | Le titre, l’artiste et la description sont libres : rien n’empêche un pair de publier un manifeste trompeur, signé à son nom. |
| **Compatibilité** | WebRTC + Web Crypto + Service Worker exigent un contexte sécurisé (HTTPS ou localhost). Derrière un NAT symétrique, un TURN est nécessaire — et il coûte. |

## 4. Ce que nous mesurons, et ce que nous ne mesurons pas

**Mesuré (affiché en direct)**

- octets émis/reçus par les DataChannels, débit instantané (fenêtre glissante) ;
- RTT par pair (`ping`/`pong`), `currentRoundTripTime` et `availableOutgoingBitrate` de
  `getStats()`, types de candidats (direct vs `relay`) ;
- chunks servis/récupérés/rejetés, replicas confirmés par accusé de réception ;
- quota et usage IndexedDB (`navigator.storage.estimate`) ;
- latence HTTP et uptime du serveur, nombre de salons/pairs vus par le serveur.

**Non mesuré (assumé)**

- consommation énergétique ( joules, CO₂ ) : impossible de façon fiable dans un navigateur ;
- « temps de développement économisé » : contre-factuel ;
- prix d’hébergement : dépend du fournisseur.

## 5. Licence et ressources

- Code du projet : **MIT** (voir `LICENSE`), conforme à l’exigence de licence libre de la Nuit.
- `qrcode-generator` (Kazuhiko Arase) et `jsQR` (Cosmo Wolfe) : **MIT**, vendorisés dans
  `public/vendor/`. Aucune autre dépendance, aucun service payant, aucune police distante,
  aucune image distante.
