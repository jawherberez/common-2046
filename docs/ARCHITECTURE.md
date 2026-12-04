# Architecture — COMMON / 2046 V4.0

## 1. Vue d’ensemble

```
┌──────────────────────── navigateur A ────────────────────────┐
│  UI (js/ui/*)                    P2P LAB                      │
│      │                                                        │
│  MeshManager (net/mesh.js)  ──  TransferEngine (net/transfer) │
│   ├─ MessageGuard (core/protocol)   ├─ chunking + SHA-256     │
│   ├─ ForwardCache / routing         ├─ replication policy     │
│   ├─ PeerLink ×N (net/peer.js)      └─ IndexedDB (net/store)   │
│   │     └── RTCPeerConnection + DataChannel                   │
│   └─ SignalingClient (net/signaling) ──────┐                  │
└──────────────────────────────┬──────────────┼────────────────┘
                               │ SDP/ICE      │ SDP/ICE (opaque)
                    ┌──────────▼──────────────▼────────┐
                    │  server/index.js (minimal)       │
                    │  • fichiers statiques            │
                    │  • salons en mémoire             │
                    │  • relais SDP                    │
                    │  • /api/health, /api/config      │
                    └──────────────────────────────────┘
                               │ DTLS (WebRTC)
                    ┌──────────▼───────────────────────┐
                    │  navigateur B : mêmes composants │
                    └──────────────────────────────────┘
```

Le serveur ne participe **jamais** au transport des archives : les `DataChannel` sont
pair-à-pair et chiffrés par DTLS. Uniquement deux usages serveur :

1. `/api/health`, `/api/config` (diagnostic, jamais appliqué aux décisions P2P) ;
2. `/ws?room=R&peer=P` : présence du salon + `signal` relayé (SDP/ICE), sans stockage.

## 2. Identité et authentification des messages

- `createIdentity()` génère une paire **ECDSA P-256** (Web Crypto, extractible pour la
  persistance locale uniquement).
- `peerId = base64url(SHA-256(pub.x + "." + pub.y)[0..11])` → 16 caractères.
- Signature = ECDSA/SHA-256 sur `canonicalJson({v,id,from,to,type,ts,ttl,payload,room})`
  (clés triées récursivement → re-sérialisation stable).
- Les messages sensibles exigent une signature : `hello`, `archive-announce`,
  `replica-ack`, `chunk-req`, `admission`. `ping`/`pong` restent légers (aucun état).
- Le modèle est **TOFU** (trust-on-first-use) : la première clé vue pour un `peerId` est
  mémorisée pour la session. Le protocole ne prétend pas résoudre Sybil.

## 3. Enveloppe et filtre d’entrée

```json
{ "v":1, "id":"...", "from":"peerId", "to":"peerId|*", "type":"chunk-req",
  "ts":1730000000000, "ttl":3, "payload":{...}, "pub":{"x":"..","y":".."}, "sig":"..." }
```

`MessageGuard.check()` (synchrone) :

| Contrôle | Règle |
| --- | --- |
| version | `v === 1` |
| forme | id 4–96, from 4–40, to ≤ 40, ts entier |
| fraîcheur | `|now − ts| ≤ 5 min` |
| TTL | `0..5` |
| taille | ≤ 96 Ko (JSON UTF-8) |
| payload | schéma par type (indices entiers, hash hex 64, tableaux bornés) |
| origine | rejet de ses propres messages |
| déduplication | `from:id` pendant 5 min, capacité 4096 |
| débit | bucket 60 messages puis 12/s par pair |
| signature | requise pour les types sensibles, vérifiée en asynchrone |

Un message adressé à un autre pair (`to ∉ {self, *}`) passe au routeur au lieu d’être
livré : c’est la brique de la signalisation décentralisée et du multi-saut.

## 4. Cycle de vie d’un lien

```
A                                   B
│ createOffer (DataChannel 'c2046') │
│── signal{sdp:offer} ─────────────►│ setRemoteDescription
│                                   │ createAnswer
│◄─────────── signal{sdp:answer} ───│
│── ICE candidats (trickle) ───────►│
│◄──────────── ICE candidats ───────│
│  dc.onopen → hello (to:'*')       │  dc.onopen → hello
```

- **Pas de glare** : l’identifiant lexicographiquement plus petit initie ; l’autre attend
  2,5 s avant de tenter à son tour (navigateur throttlé, ICE lent).
- Un `signal` peut arriver par WebSocket **ou** par un `DataChannel` existant
  (`relaySignal`), ce qui permet de se passer entièrement du serveur.
- Invitation QR : `createOffer` + attente de fin de collecte ICE (≤ 3,5 s) → tout le SDP
  part dans le QR. La réponse revient par QR également (`completeInvite`).

## 5. Modèle de données (IndexedDB `common2046`)

| Store | Clé | Contenu |
| --- | --- | --- |
| `archives` | `id` (SHA-256 du fichier) | manifeste signé, versionné |
| `chunks` | `[archiveId, index]` | octets vérifiés + hash attendu |
| `acks` | `[archiveId, peer]` | `{chunks[], hashOk, at}` observés |
| `pending` | auto | opérations hors-ligne à rejouer |
| `kv` | `k` | mode, salon, réglages, blocages, signalements |

Manifeste :

```json
{ "id":"<sha256>", "title":"...", "artist":"...", "year":2046, "mime":"image/png",
  "size":123456, "chunkSize":65536, "chunkCount":2, "sha256":"<sha256>",
  "hashList":["<sha256 chunk 0>","<sha256 chunk 1>"], "author":"peerId",
  "authorPub":{"x":"..","y":".."}, "version":0, "createdAt":0, "updatedAt":0,
  "sig":"<ecdsa>" }
```

`id === sha256` ⇒ adressage par contenu : deux pairs qui possèdent le même fichier
convergent sur la même archive, sans coordination.

## 6. Transfert et réplication

```
A (détenteur)                                  B (nouveau pair)
│ archive-announce {record}  ────────────────► │ valide + signe + stocke le manifeste
│ replica-ack {chunks:[0..n], hashOk:true} ──► │ enregistre A comme replica
│                                              │
│ ◄──────────── chunk-req {indices:[…]} ─────── │ (répartition sur les détenteurs)
│ chunk-res (binaire) ────────────────────────► │ SHA-256 par chunk → stockage
│                                              │ finalize → SHA-256 global
│ ◄──────────── replica-ack {hashOk:true} ───── │ annonce sa copie
```

- **Trame binaire** : `[0x43][type][u32 headerLen][header JSON][octets]`.
  Pas de base64 dans le chemin chaud.
- **Backpressure** : `bufferedAmount > bufferHigh` → pause ; reprise sous `bufferLow`.
- **Reprise** : les chunks vérifiés restent en base ; la reprise ne redemande que les
  manquants (test E2E « resume »).
- **Multi-sources** : les manquants sont répartis entre détenteurs, concurrence bornée par
  le mode ; un pair qui n'a pas le manifeste reçoit un `archive-request` puis un rappel.
- **Réparation** : boucle `tick()` (1,5–6 s selon le mode) recalcule
  `replicaHealth` et émet `replica-push` vers les pairs qui n'ont pas tout.

### Santé de réplication

`confirmed = #{pairs distincts avec hashOk et tous les chunks} + (copie locale complète ? 1 : 0)`

`state = healthy (≥3) | degraded (2) | fragile (1) | critical (0)`

Aucune valeur n’est inventée : un pair non confirmé n’est pas compté, même s’il a annoncé
posséder l’archive.

## 7. Routage et auto-cicatrisation

```
decideRoute(envelope, self, neighbors, cache)
  ├─ to === self            → deliver
  ├─ to est un voisin       → forward direct
  ├─ to inconnu && ttl > 0  → forward vers ≤ fanout voisins (hors expéditeur)
  └─ sinon                  → drop (ttl-exhausted | no-route)
```

- `ForwardCache` : anti-boucle par `id`, fenêtre 60 s, capacité 2048.
- `ttl` décrémenté à chaque saut ; `maxTtl = 5` ⇒ diamètre borné.
- Heartbeat : `ping{sentAt}` / `pong{echo}` → RTT mesuré, `lastSeen` mis à jour.
  Silence > 3 × heartbeat ⇒ pair considéré mort, lien fermé, accusés purgés.
- Après une perte : la boucle de réplication repart vers d’autres détenteurs ; si la
  signalisation est disponible, le salon fournit de nouveaux candidats.

## 8. Signalisation décentralisée

Si `signaling.status !== 'online'`, `sendSignal()` empaquette le SDP dans une enveloppe
signée de type `signal`, `ttl = 5`, et l’envoie au voisin direct ou à un sous-ensemble de
voisins. Chaque nœud intermédiaire applique `decideRoute` (donc TTL et anti-boucle) jusqu’à
la destination, qui appelle `handleSignal`. C’est ce mécanisme qui rend la poignée de main
possible sans aucun serveur, et qui répare le maillage après une panne du serveur.

## 9. Conflits et versions

Enregistrements versionnés (`version` incrémentée par l’auteur). Ordre total :
`version` → `updatedAt` → `author` → `id`. `resolveRecords` est une fonction pure ⇒ tous
les pairs convergent vers le même gagnant, sans horloge synchronisée. Un conflit détecté
(deux versions égales mais contenus différents) est journalisé.

## 10. Modes et ressources

Voir `core/eco.js`. Les modes changent : degré max, concurrence de transfert, taille de
chunk, seuils de buffer, période de heartbeat/gossip/réplication, usage TURN.
Aucun impact simulé : les compteurs du LAB mesurent octets, débit, chunks et quota.

## 11. Modèle de défaillance

| Défaillance | Réaction |
| --- | --- |
| Serveur de signalisation coupé | DataChannels vivants ; SDP relayés par le maillage ; réplication continue |
| Serveur redémarré | Salons perdus (mémoire), reconnexion auto côté client, pairs déjà connectés inchangés |
| Pair fermé / onglet fermé | Détection heartbeat ou `peer-leave`, accusés purgés, réplication réparée |
| Chunk corrompu | Rejet avant stockage, `chunk-nack`, événement de sécurité, aucun octet écrit |
| Manifeste falsifié | Signature invalide ⇒ rejet, compteur `badSignature` |
| Message rejoué | Déduplication `from:id` |
| Flood | Bucket 60/12 s ⇒ rejet et fermeture si abus |
| Hors ligne | Coquille en cache, archives locales consultables, file d’opérations rejouée |
| Quota IndexedDB plein | Erreur remontée à l’UI (pas de perte silencieuse) |
| Navigateur mobile en arrière-plan | Reconnexion au retour au premier plan (`visibilitychange`) |

## 12. Choix techniques assumés

- **Zéro dépendance runtime** : le WebSocket serveur et le protocole sont écrits à la main,
  ce qui garantit que `npm start` fonctionne hors ligne, sans `node_modules`.
- **QR vendorisés** (MIT) : génération/décodage QR ne font pas partie du cœur distribué.
- **Pas de chiffrement au repos** : les pairs doivent pouvoir servir les chunks ; un
  chiffrement de bout en bout serait possible mais changerait la gestion des clés et sort
  du périmètre du défi.
- **Pas de CRDT complet** : versionnement + ordre total déterministe suffisent pour des
  notices de musée ; les conflits de contenu binaire sont éliminés par l’adressage SHA-256.
