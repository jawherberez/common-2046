# Rapport de tests — ce qui a réellement été exécuté

**Date** : 4 décembre 2026
**Environnement** : Windows, Git Bash · Node **v26.13.1** · npm 11.20 · Chrome **158.0.8127.38**
**Application testée** : `npm start` → `http://127.0.0.1:2046`

Ce rapport ne liste **que** des tests exécutés. Tout ce qui n’a pas pu être vérifié est
explicitement rangé dans « Non exécuté ».

---

## 1. Résultats globaux

| Suite | Commande | Résultat |
| --- | --- | --- |
| Tests unitaires + intégration serveur + contraste | `npm test` | **35 / 35 réussis** (28 logique, 5 serveur, 2 contraste) |
| End-to-end multi-navigateurs | `npm run test:e2e` | **15 / 15 réussis**, 0 échec, 0 ignoré (passage du 4 déc., Linux, voir §3 bis et §3 ter) |
| Session manuelle 4 contextes (navigateur Freebuff) | — | voir §4 |
| Vérification visuelle desktop + mobile | captures `docs/screenshot-*.png` | voir §5 |

Durée observée : `npm test` ≈ 5 s ; `npm run test:e2e` ≈ 80 s.

---

## 2. `npm test` — 35 tests

**Logique distribuée (28)**

- utilitaires : JSON canonique stable, base64url, formats humains, codes de salon ;
- cryptographie : identité ECDSA P-256, `peerId` dérivé et stable, signature valide,
  détection de falsification et de mauvaise clé, SHA-256 de référence (`abc`) ;
- protocole : enveloppe signée, rejet de payload modifié, bornes (version, TTL, taille,
  dérive d’horloge), schémas `chunk-req`/`replica-ack`/`signal`, déduplication, bucket de
  débit, `MessageGuard` (auto-origine, doublon), manifeste signé et manifeste falsifié ;
- découpage : nombre de chunks, hachage par chunk et global, vérification, réassemblage
  avec chunk corrompu, compteur de débit, indices manquants ;
- conflits : gagnant déterministe dans les deux ordres, fusion, incrément de version ;
- réplication : santé (self + pairs distincts), états `healthy/degraded`, planification
  privilégiant un pair partiel, exclusion des pairs déconnectés ;
- routage : livraison locale, transfert direct, fanout borné, anti-boucle, TTL épuisé,
  `decrementTtl`, `path`/`canRelay` ;
- maillage : score latence/relais/silence, sélection avec limite de degré, admission d’un
  meilleur voisin, saturation ;
- éco : profils bornés, `nextMode` cyclique, mode inconnu → balanced ;
- trame binaire : aller-retour en-tête + corps, rejet d’une trame invalide ;
- invitations : compression/décompression, refus d’un format inconnu, fragmentation,
  réassemblage dans le désordre, refus d’un jeu incomplet.

**Serveur (5)** — serveur réel démarré sur un port aléatoire :

1. `/api/health` renvoie des compteurs réels ;
2. fichiers statiques servis, `sw.js` en `no-store`, traversée de chemin refusée ;
3. salons WebSocket : accueil, `peer-join`, relais SDP, `peer-unreachable`, `peer-leave` ;
4. salon invalide refusé (fermeture) et trame de 200 Ko → socket fermée ;
5. présence **en mémoire** : le salon disparaît avec son dernier pair.

**Contraste (2)** — `tests/contrast.test.js`, ajouté après la passe de lisibilité :

1. chaque paire de tokens respecte son seuil WCAG calculé (texte et descriptions ≥ 7:1,
   métadonnées ≥ 4,5:1, accents ≥ 4,5:1) — 10 paires vérifiées ;
2. garde-fous de surface : `.card`, `.panel`, `.stat`, `.chip` restent **opaques**,
   `.card__desc` et `.section-note` utilisent `--text-2`, taille de description ≥ 0,9rem.
   Ce test échoue si quelqu’un réintroduit un `rgba()` derrière du texte.

---

## 3. `npm run test:e2e` — 12 scénarios réels

Chrome lancé en headless sur un port de débogage, **contextes navigateur isolés** (localStorage
et IndexedDB séparés), serveur réel sur `:2391`. Sortie du dernier passage :

| # | Scénario | Résultat observé |
| --- | --- | --- |
| 1 | `npm start` sert l’app + la signalisation | HTML + `/api/health` + `/api/config` OK |
| 2 | Créer/rejoindre un salon (3 pairs isolés) | salon `E2E2302`, 3 identités distinctes, maillage complet (degré 2) |
| 3 | DataChannel réel + RTT mesuré | `cPXmW=1 ms`, `_vWtw=2 ms` |
| 4 | Publier et répliquer sur 3 pairs | 333 000 o, 6 chunks, **3/3 replicas confirmés** |
| 5 | Poignée de main QR sans serveur | payload 848 o, **6 chunks reçus** par le 4ᵉ pair, **aucun** client de signalisation |
| 6 | Coupure de la signalisation | WebSocket tué, **2 canaux ouverts**, 2 pongs (5 ms) sans serveur |
| 7 | Panne d’un pair | lien fermé, accusés purgés, santé recalculée |
| 8 | Reprise de transfert interrompu | chunk 5 supprimé puis restauré (6/6), SHA-256 revérifié |
| 9 | Rejet d’un chunk corrompu | `chunk-nack` reçu, octets corrompus jamais stockés |
| 10 | Rejet d’un message forgé | pair récepteur : `rejected +1` avant tout effet applicatif |
| 11 | Persistance hors-ligne | IndexedDB `idb` aller-retour OK, SW présent et contrôlant la page, 1 cache |
| 12 | Vue mobile 390×844 | aucun débordement horizontal, menu hamburger visible |

---

## 3 bis. Passage du 4 décembre (refonte Salon) — Linux, Node v22.23.5, Chrome headless

État de départ mesuré **avant** toute modification : `npm test` 35/35, `npm run test:e2e`
**7/12** (scénarios 6 à 10 en échec, de façon reproductible sur deux passages). Cause et
correctif : `docs/UI-WHATSAPP.md` §3 (glare sur un canal déjà ouvert → effondrement en
cascade du maillage).

Note : sous Node 22, `node --test tests/` refuse un répertoire. Le script `npm test`
liste désormais les trois fichiers explicitement (portable de Node 20 à 26).

Après correctifs, sortie réelle :

| # | Scénario | Résultat observé |
| --- | --- | --- |
| 1–12 | Scénarios historiques | **12/12**, dont coupure serveur : 2 canaux ouverts, 2 pongs sans serveur |
| 13 | Arrivée par lien de salon (`#/salon?code=`) | hôte : « Appareil MQEO a rejoint le salon » · arrivant : « Bienvenue : vous êtes connecté avec Appareil JSIG » · **1 lien de chaque côté**, aucun clic |
| 14 | Arrivée par invitation QR (`acceptInvite` avec `autoJoin`) | `relayed=true`, `invite-completed` noté chez l’hôte, toasts des deux côtés, **1 lien, 0 lien orphelin, 0 invitation en attente** après 5 s |

`npm test` : 35/35. Le test de contraste couvre 6 paires supplémentaires (bulles,
pastilles, code du salon).

Captures recapturées en 1280×900 au navigateur headless avec deux contextes isolés :
`screenshot-salon-accueil.png`, `screenshot-salon-hote.png`, `screenshot-salon-invite.png`,
`screenshot-invitation-qr.png`, et `screenshot-mobile.png` en 390×844 (débordement
horizontal mesuré : 0 px).

## 3 ter. Hébergement statique, code à 6 chiffres, scanner (4 déc., matin)

| Vérification | Résultat observé |
| --- | --- |
| E2E 15 — code 6 chiffres via tracker | bouton Inviter : **2 choix** ; 6 chiffres tapés dans l’interface → tracker WebTorrent local (`tests/e2e/mini-tracker.js`, même protocole que les trackers publics) : 1 offre et 1 réponse relayées, **1 lien P2P**, pong reçu (RTT 1 ms), « … a rejoint le salon » / « Bienvenue : … », panneau refermé seul |
| Scanner, décodage réel | Chrome avec caméra factice filmant un QR `…/#/salon?code=482913` : décodé par jsQR en **313 ms**, salon rejoint, scanner fermé, retour sur `#/salon` |
| Rendu mobile 390×844 | accueil, Créer, Rejoindre et scanner capturés (`docs/screenshot-mobile-*.png`) |
| `npm test` | 36/36 (nouveau : code 6 chiffres, lecture des QR, empreinte d’essaim) |

**Non vérifié** : trackers publics réels (réseau du poste de test filtré), téléphone réel,
`BarcodeDetector` (absent du Chrome Linux headless ; le chemin jsQR est celui de Safari iOS),
connexion entre deux réseaux différents via STUN.

## 4. Session manuelle — 4 contextes indépendants

Profil normal (A) + trois fenêtres de navigation privée (B, C, D), tous sur
`http://127.0.0.1:2046`, salon `MUSEE1`.

| Étape | Observation réelle |
| --- | --- |
| A publie une note (9,8 Ko) | 1 chunk, `confirmed 1/1` (seul détenteur) |
| A, B, C se connectent | A et C à 2 voisins, RTT 1–5 ms, `direct/relais = 3/0` |
| B publie une fresque de 450 000 o | 7 chunks |
| A et C récupèrent la fresque | A reçoit 456 360 o, C 468 775 o en P2P ; `local 7/7` |
| Réplication des deux archives | **3/3 replicas confirmés** sur A, B et C |
| LAB (onglet C) | **8/8 tests passés** avec valeurs mesurées |
| — test DataChannel | pongs à 3 ms sur 2 canaux |
| — test coupure signalisation | WS `killed`, 1 canal ouvert, pong 15 ms |
| — test panne de pair | 2 → 1 lien, accusé retiré, replicas **3 → 2/3** |
| — test corruption | chunk 0 corrompu rejeté par `53Ck…q9z` (nack) |
| — test reprise | chunk 6 supprimé puis récupéré : 6 → 7/7 |
| — test hors-ligne | chunk 2 Ko écrit/relu, SW contrôlant, 1 cache |
| — test latence | RTT moyen 4 ms (3 ms / 4 ms) |
| — test 3 replicas | 2/2 archives à 3 replicas confirmés |
| D : QR sans serveur | `mesh.signaling === null`, 1 canal ouvert, **7/7 + 1/1 chunks** récupérés |
| Topologie | 3 nœuds + centre « MOI », liens directs, animation sur trafic réel |

> La session a aussi servi à corriger des bugs réels (voir §6), donc les valeurs ci-dessus
> proviennent de l’état final du code, pas d’une version intermédiaire.

---

## 5. Vérification visuelle

- `docs/screenshot-archives.png` — vue Archives (recapturée en 1280×900 le 4 déc.) (cartes, santé, statistiques).
- `docs/screenshot-lab.png` — P2P LAB : 3 pairs, RTT 1 ms, `3/0` direct/relais, serveur 5 ms,
  `8/8` tests, topologie.
- `docs/screenshot-hold-confirm.png` — modal destructif avec maintien pour confirmer
  (« Effacer — maintenir 0,9 s », indice lié par `aria-describedby`).
- `docs/screenshot-impact.png` — (recapturée en 1280×900 le 4 déc.) vue Impact & limites : 0 octet d’archive côté serveur,
  87 SDP relayés (~1 073 o chacun), 449 Ko échangés entre navigateurs, répartition du code.
- `docs/screenshot-mobile.png` — 414×896 : navigation repliée, statistiques en 2 colonnes,
  aucun débordement.

Mesures de mise en page (via `getComputedStyle`/`scrollWidth`) : `innerWidth 414`,
`scrollWidth 399`, `overflowX = false`, `#nav-toggle` visible (`display:flex`),
6 puis 7 liens de navigation.

---

## 6. Bugs trouvés pendant les tests, et corrigés

| Bug | Symptôme observé | Correctif |
| --- | --- | --- |
| Longueur de trame binaire (off-by-one) | **100 % des chunks rejetés** (`size-mismatch`) | allocation `6 + headerLen + bodyLen` au lieu de `7 + …` |
| `hello` adressé à l’identifiant temporaire d’un lien entrant | le pair distant recevait `relayOnly` et ignorait le message | `hello` envoyé avec `to:'*'` sur le lien concerné |
| Accusés de réplication jamais réémis après reconnexion | `confirmed` bloqué à 1 malgré 3 copies | ré-annonce périodique + `onPeerUp` annonce les archives détenues |
| `replica-push` pour une archive inconnue ignoré silencieusement | la réplication ne démarrait jamais pour un nouveau pair | `archive-request` + file `pendingPushes` rejouée à l’annonce |
| Glare d’offres simultanées | deux `RTCPeerConnection` pour un même pair | initiateur déterministe + secours après 2,5 s + fermeture de l’offre en conflit |
| Service Worker en cache-first sur le code | les correctifs n’arrivaient pas dans l’onglet | code servi en **network-first**, cache en secours |
| `label` de dropzone en `inline` | texte débordant de la zone pointillée | `display:flex` + largeur 100 % |
| `port` ignoré si `PORT=0` dans l’environnement | serveur sur un port éphémère | `PORT > 0` sinon 2046, `--port=` explicite |
| Étiquette par défaut « Anonyme » partout | nœuds indiscernables dans la topologie | repli sur l’identifiant court, puis « Appareil XXXX » (4 déc.) |
| Offre reçue d’un pair déjà connecté traitée en glare | tous les canaux tombent pendant une réplication (E2E 7/12) | `pending` vidé à l’ouverture, glare réservé aux liens non ouverts |
| Réponse SDP sans `inviteId` appliquée à n’importe quelle invitation | invitation QR détournable par une réponse tardive | correspondance stricte sur `inviteId` |
| Nom du salon non relu après `setLabel` | « Appareil NET9 (vous) » au lieu du nom saisi (vu en capture) | `refresh()` relit `mesh.identityLabel` |

---

## 6 bis. Interactions adaptées de `gui-moments` — vérifications du 4 déc.

Exécutées dans le navigateur réel (onglet de test, profil isolé) :

| Vérification | Résultat observé |
| --- | --- |
| Maintien pour confirmer (effacement) | `pointerdown` → classe `is-holding` active ; après 900 ms : archives **2 → 0**, chunks **0**, octets **0** ; le modal s’est fermé seul |
| Un clic simple n’efface plus | le clic sur la tuile ne fait qu’ouvrir le modal ; aucun effacement sans maintien |
| Accessibilité du maintien | `aria-label` = « Effacer — maintenir 0,9 s pour confirmer » (virgule décimale), indice présent et relié par `aria-describedby`, bouton atteignable au clavier |
| `prefers-reduced-motion` | profil test avec réduction d’animation active : la jauge de maintien conserve **0.9s** de transition (mesuré) car c’est un délai de sécurité, pas une décoration |
| Houle de progression | style `.progress.is-active` appliqué aux transferts en cours ; rendu vérifié par injection de classe, **pas observé sur un transfert réel** |
| Confirmation de copie | code en place (`flashCopied`), **non exercé au runtime** dans cette session |

## 7. NON exécuté — limites du rapport

Ces points **n’ont pas** été testés et ne doivent pas être présentés comme validés :

1. **Coupure réseau réelle** (mode avion/DevTools offline) : la persistance IndexedDB et le
   Service Worker ont été vérifiés, mais pas un cycle complet hors-ligne → reconnexion avec
   rejeu de la file `pending`.
2. **Connexion TURN relayée** : aucun serveur TURN configuré, donc `direct = 3, relais = 0`.
   Le code et l’affichage existent, l’observation n’a pas eu lieu.
3. **Multi-sauts réels (> 1 saut)** : couvert par tests unitaires (`decideRoute`, TTL,
   anti-boucle) mais aucune topologie forcée en chaîne n’a été construite.
4. **Élagage de voisins sous pression** : le mode Balanced autorise 4 voisins, la session en
   comptait 3 — la limite n’a pas été atteinte.
5. **Téléchargement simultané depuis 2 détenteurs** : la répartition multi-sources est
   implémentée, mais les scénarios réels ont toujours eu un détenteur par archive.
6. **Backpressure sous saturation** : seuils `bufferedAmount` implémentés, aucune mesure de
   débit sous mémoire contrainte.
7. **Scan caméra réel** : pas de caméra disponible ; le chemin « coller l’invitation » a été
   utilisé. `BarcodeDetector`/`jsQR` ne sont donc pas validés en conditions réelles.
8. **Mode admission « approuver chaque pair »**, **blocage/signalement** : implémentés, non
   exercés dans une session à deux pairs.
9. **Appareils réels iOS/Android** : seule l’émulation de viewport a été testée.
10. **Audit d’accessibilité (aXe/Lighthouse)** : non exécuté. Les bases sont en place
    (`skip-link`, focus visible, piège de focus, `aria-*`, `prefers-reduced-motion`).
11. **Test de charge** au-delà de 4 pairs.
12. **Déploiement HTTPS public** : non réalisé (voir `docs/AXOPEN-COMPLIANCE.md` §D).

---

## 8. Reproduire

```bash
npm test                    # 33 tests
npm run test:e2e            # 12 scénarios navigateur (Chrome ou Edge requis)
npm run test:e2e -- --headed   # pour voir les fenêtres pendant l’exécution
```

Prérequis E2E : un binaire Chrome/Edge (détection automatique, sinon `CHROME_PATH=…`).
Si aucun navigateur n’est trouvé, le harnais s’arrête en **SKIP** explicite — jamais en
« réussi ».
