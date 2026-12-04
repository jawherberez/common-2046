# Interface « messagerie » — l’accueil Salon

Objectif : une personne qui n’a jamais entendu parler de WebRTC doit pouvoir, sans aide,
créer un salon, faire entrer un deuxième appareil et partager un fichier.

![Accueil, hôte](screenshot-salon-hote.png)

## 1. Structure retenue

Calquée sur une messagerie de groupe, parce que c’est le modèle mental que tout le monde
connaît déjà :

```
┌──────────────── colonne ────────┐ ┌──────────────── conversation ─────────────────┐
│ Code du salon   K7M2QX          │ │ (K) Salon K7M2QX · Vous et 1 autre appareil   │
│ [Afficher le QR] [Copier lien]  │ ├───────────────────────────────────────────────┤
│                                 │ │        Vous êtes dans le salon K7M2QX…        │  pastilles
│ Dans le salon (2)               │ │           Yassine a rejoint le salon          │  système
│ (M) Mariam (vous)        ●      │ │                          ┌──────────────────┐ │
│ (Y) Yassine              ●      │ │                          │ Texte  Notice…   │ │  mes fichiers
│                                 │ │                          │ 121 Ko · Reçu par│ │  à droite
│ ▸ Changer de salon              │ │                          └──────────────────┘ │
│                                 │ ├───────────────────────────────────────────────┤
│                                 │ │ [Partager un fichier]  ou glissez-le ici      │
└─────────────────────────────────┘ └───────────────────────────────────────────────┘
```

- **Sans salon**, la colonne devient un écran de démarrage : votre nom, « Créer un
  salon » (code aléatoire de 6 caractères sans caractères ambigus), « Rejoindre » avec un
  code, « Scanner un QR d’invitation ».
- **Le code du salon** est l’élément fort de l’écran : grand, espacé, à recopier ou à
  dicter. C’est volontairement le seul élément « voyant ».
- **Messages système** (arrivées, départs, coupure du serveur) : pastilles centrées.
- **Fichiers** : bulles, à droite pour les vôtres, à gauche avec le nom de l’auteur
  pour les autres. Statut réel : « Réception… 3/6 morceaux », « Reçu et vérifié »,
  « Reçu par N appareils » (accusés de réplication réels, jamais estimés).
- **Un seul geste d’envoi** : « Partager un fichier », ou glisser-déposer sur la
  conversation.
- Dans le salon, les boutons sont en casse normale et en police sans empattement. Le
  style « terminal » (majuscules, monospace) reste sur les écrans techniques
  (Démonstration, Réseau, Sécurité), qui s’adressent au jury.

## 2. Automatisation de l’arrivée

| Comment on arrive | Ce qui se passe, sans aucun clic d’acceptation |
| --- | --- |
| Code tapé | `joinRoom()` → la présence du serveur annonce le pair → `maybeConnect()` ouvre le canal. |
| Lien `…/#/salon?code=K7M2QX` (ou QR du salon scanné avec l’appareil photo) | `handleInviteHash()` lit le code, entre dans le salon, même chemin que ci-dessus. |
| QR d’invitation (offre WebRTC) | décodage → `acceptInvite(…, { autoJoin: true })` : l’invité entre dans le salon de l’hôte, sa réponse part par la signalisation avec l’`inviteId`, l’hôte la reconnaît (`completeRelayedInvite`) et sa fenêtre d’invitation se ferme seule. Si le serveur est injoignable, le QR de réponse s’affiche (plan B sans serveur, exigé par le défi). |

**Messages affichés** (toast + pastille dans la conversation, même phrase) :

- chez celui qui arrive : « Bienvenue : vous êtes connecté avec Mariam » ;
- chez ceux qui sont déjà là : « Yassine a rejoint le salon » ;
- au départ : « Yassine a quitté le salon ».

Le choix de la phrase repose sur un fait observé, pas sur une supposition : la présence
du serveur distingue `welcome` (membres déjà là quand on entre) de `peer-join`
(arrivés après nous) ; pour une invitation QR, l’hôte est « déjà là » et l’invité
« arrive ». Le message n’est émis qu’une fois par personne et par salon, à la réception
de son `hello` signé, donc avec son vrai nom. Une renégociation de canal ne le répète pas.

Sans nom choisi, une personne s’appelle « Appareil K7M2 » (4 premiers caractères de son
identifiant), plutôt qu’un identifiant illisible.

## 3. Correctifs de maillage découverts en route

Le scénario E2E « Signaling outage » échouait de façon reproductible au départ (7/12) :
tous les canaux tombaient pendant la réplication. Cause mesurée par instrumentation :
`acceptOffer()` traitait toute offre d’un pair déjà connecté comme un « glare » et
**fermait le canal ouvert**, parce que l’entrée `pending` n’était jamais retirée après
l’ouverture. Le premier canal fermé entraînait des reconnexions, qui en fermaient
d’autres, en cascade.

- `onLinkOpen()` retire l’entrée `pending` du lien ouvert ;
- `acceptOffer()` ne ferme pour glare qu’un lien **non ouvert** ;
- `completeRelayedInvite()` n’accepte plus qu’une réponse portant l’`inviteId` exact.
  Avant, une réponse SDP tardive sans `inviteId` pouvait détourner une invitation QR en
  attente.
- Pendant qu’une invitation QR est en cours, `maybeConnect()` diffère de 4 s la connexion
  vers un nouveau venu, pour ne pas créer un second canal vers la même personne.

## 3 bis. Version du 4 déc. (matin) : déploiement Cloudflare

Retour terrain sur le site déployé : le code ne permettait pas de se rejoindre (aucun
`/ws` sur un hébergement statique), le scan ouvrait une petite vidéo dans une fenêtre,
et « Inviter » mélangeait quatre méthodes. Corrigé :

- **Inviter = deux choix** : *Créer* (code 6 chiffres + un seul QR) / *Rejoindre* (code ou
  scan). La poignée de main offre/réponse est déplacée dans *Démonstration*.
- **Code à 6 chiffres** : champ numérique (`inputmode=numeric`,
  `autocomplete=one-time-code`), connexion automatique au 6ᵉ chiffre.
- **Scanner plein écran** : caméra arrière, cadre assombri autour, ligne de balayage
  (désactivée si `prefers-reduced-motion`), vibration et cadre vert à la détection,
  bouton lampe si le téléphone le permet, repli « Saisir le code » si la caméra est
  refusée. `BarcodeDetector` quand disponible, sinon jsQR sur le seul carré central.
- **Mise en relation sans serveur à nous** : trackers WebTorrent publics
  (`net/tracker.js`), choisis automatiquement quand `/api/health` ne répond pas.
- **STUN par défaut** hors réseau local : sans lui, deux téléphones sur deux réseaux ne
  pouvaient pas se connecter.

![Créer](screenshot-mobile-creer.png) ![Rejoindre](screenshot-mobile-rejoindre.png) ![Scanner](screenshot-mobile-scanner.png)

## 4. Alternatives écartées

Méthode de référence : `plugins/djosibug/skills/prototype/UI.md` (plugin GitHub
[jawherberez/djosibug](https://github.com/jawherberez/djosibug), vendorisé). Elle consiste
à proposer des variantes structurelles commutables par `?variant=`, à garder la gagnante
et à ne jamais livrer le sélecteur.

**Honnêteté : une seule structure a été implémentée.** Les variantes ci-dessous ont été
examinées sur papier, pas codées ni comparées dans le navigateur.

| Variante | Pourquoi écartée |
| --- | --- |
| Tableau de bord (cartes de statistiques en tête, ancienne page d’accueil) | Parle d’« pairs », de « signalisation », de « débit » : incompréhensible pour un visiteur, et met les chiffres avant l’action. |
| Assistant pas à pas plein écran (1. nom, 2. salon, 3. inviter) | Clair la première fois, pénible ensuite ; cache la conversation qui prouve que le P2P fonctionne. |
| Chat libre façon WhatsApp avec saisie de texte | Hors périmètre du défi, dilue le propos (règle du projet). Seuls les fichiers et les faits réels apparaissent dans le fil. |

## 5. Ce qui n’a pas été vérifié

- Aucun test sur téléphone réel ni scan caméra réel. Le scan est couvert par le même
  appel (`acceptInvite` avec `autoJoin`) que celui exercé en E2E.
- Aucun audit aXe ou Lighthouse. Contrastes vérifiés par `tests/contrast.test.js`, qui
  couvre désormais aussi les bulles, les pastilles et le code du salon.

Voir aussi : `docs/UI-MOMENTS.md` (interactions adaptées de `guanmo-ai/ui-moments`).
