# Guide de démonstration — 7 minutes devant le jury

## Préparation (5 minutes avant)

```bash
npm start          # http://localhost:2046
```

Ouvrir **trois** navigateurs/contextes :

| Fenêtre | Comment | Rôle |
| --- | --- | --- |
| A | Chrome, fenêtre normale | le musée de référence |
| B | Chrome, navigation privée | premier replica |
| C | Firefox (ou 2ᵉ navigation privée) | second replica |
| D | optionnel, navigation privée | démonstration QR sans serveur |

Astuce : agrandir la fenêtre A sur `#/lab` pour la partie mesures, et garder B et C prêts.

---

## 1. Le problème (30 s)

> « AXOPEN nous demande de débrancher le serveur. Ici, le serveur ne sait rien : il sert des
> fichiers et relaie deux offres WebRTC. Aucune archive, aucune base, aucun octet de fichier. »

Montrer `server/index.js` : 468 lignes, une `Map` de salons, un relais `signal`.

## 2. Créer le réseau (60 s)

- A : **Inviter → Créer une invitation → Générer** (le QR s’affiche, payload ~850 octets).
- B : **Inviter → Rejoindre → coller** l’invitation → **Accepter** → afficher le QR de réponse.
- A : coller la réponse → **Finaliser**.
- A et B affichent **1 pair** et un RTT mesuré dans `#/lab`.

> « Le SDP a circulé par QR, sans serveur. La réponse aussi. C’est déjà du P2P complet. »

Variante plus rapide sur scène : **Inviter → Par le serveur**, même code de salon dans A/B/C.

## 3. Publier et répliquer (90 s)

- A : **Archives → Déposer un fichier** (une image ou un PDF de ~1 Mo).
- Afficher la carte : `3 chunks`, badges de réplication.
- Attendre 5–10 s : `confirmed 3/3` sur A, B et C.
- `#/lab` → tableau « Réplication par archive » : chunks locaux, détenteurs, état.

> « Trois copies vérifiées par SHA-256 sur trois navigateurs distincts. Les accusés de
> réception sont la seule preuve acceptée : un pair qui annonce sans servir ne compte pas. »

## 4. Le moment du défi : couper le serveur (60 s)

Dans le terminal : **Ctrl+C** sur `npm start`.

- La page A perd le statut serveur (chip rouge, LAB « hors ligne »).
- Les transferts continuent : publier une nouvelle note sur A → elle apparaît sur B et C.
- `#/lab` → **Exécuter** le test 2 « Débrancher la signalisation » : il coupe le WebSocket
  côté navigateur, vérifie les pongs et affiche le RTT mesuré sans serveur.

> « Le serveur est mort. Les canaux sont toujours là, le hachage et la réplication aussi. »

Relancer ensuite `npm start` : la présence revient, les canaux déjà ouverts sont intacts.

## 5. Prouver l’absence de données côté serveur (45 s)

- `#/impact` :
  - **Octets d’archive côté serveur : 0** — la preuve la plus directe.
  - **Signalisation relayée** : ~75 SDP pendant la session, ~850 octets chacun,
    soit quelques dizaines de Ko de JSON de contrôle.
  - **Échangé entre navigateurs** : les 449 Ko d’archives, jamais passés par lui.
  - Répartition du code : **5 % backend**, **37 % logique P2P**.
- Optionnel : `curl http://localhost:2046/api/health` → compteurs réels, mystérieusement
  vides de toute archive.

## 6. Résilience (60 s)

- A : **Réglages → Effacer les données locales** (ou fermer l’onglet B).
- Le replica disparaît, la santé passe de 3/3 à 2/3, la réplication se relance vers C.
- `#/lab` → test 3 « Panne d’un pair » : lien fermé, accusé purgé, santé recalculée.
- Test 5 « Reprise de transfert » : un chunk est supprimé puis récupéré depuis un autre pair.

## 7. Sécurité et honnêteté (60 s)

- `#/security` : empreinte ECDSA de l’identité, compteurs du filtre, journal des rejets.
- `#/lab` → test 4 : un chunk corrompu est **rejeté** par le pair (nack).
- Lire la section « Limites assumées » : modération, persistance, Sybil, IP visible.
- `#/impact` : « nous n’affichons pas d’économie d’énergie, nous ne pouvons pas la mesurer ».

> « Nous préférons une limite affichée à une statistique inventée. »

## 8. Hors ligne (45 s)

- `#/settings` : montrer le Service Worker (PWA installable), le quota IndexedDB.
- Couper le Wi-Fi : l’interface reste utilisable, les archives locales s’ouvrent.
- Rebrancher : les opérations en attente repartent.

---

## Réponses aux questions probables

**« Est-ce que ça marche entre deux machines ? »**
Oui, sur le même réseau via `npm run start:lan` et l’IP LAN. Pour deux réseaux différents,
HTTPS + TURN (`docs/HTTPS.md`). Le QR remplace le serveur, pas le NAT.

**« Combien ça coûte ? »**
Aucun prix affiché. Structurellement : un site statique + un relais SDP facultatif ; aucune
base, aucun egress d’archive, coût marginal par utilisateur nul côté serveur. Le coût réel
(bande passante, stockage, batterie) est déplacé vers les pairs — nous le disons.

**« Et la modération ? »**
Aucune autorité centrale : blocage et signalement locaux. C’est une limite assumée du P2P,
affichée dans le produit.

**« Pourquoi pas IPFS/libp2p ? »**
Choix d’éco-conception : zéro dépendance, zéro bundler, 468 lignes de backend. WebRTC natif
suffit pour des archives de quelques Mo et évite une couche de plus à maintenir.

**« Combien de pairs au maximum ? »**
Degré borné (2/4/6 selon le mode) ; le maillage reste connecté par voisinage, la réplication
vise 3 copies. Testé à 4 nœuds réels (3 + 1 en QR). Aucune prétention au-delà sans campagne
de charge dédiée.

## Plan B (si le réseau ou la caméra échoue)

- Pas de caméra : onglet **Rejoindre → coller l’invitation** (chemin utilisé par la suite E2E).
- Pas de Wi-Fi : `docs/screenshot-*.png` + `npm test` (33 tests) + `npm run test:e2e`
  (12 scénarios navigateur réels) enregistrés avant la démo.
- Pas de seconde machine : navigation privée (identités et IndexedDB séparés).
