# Déploiement HTTPS — procédure complète

WebRTC, Web Crypto, la caméra et les Service Workers exigent un **contexte sécurisé** :
`https://` ou `http://localhost` / `127.0.0.1`. Cette page couvre les trois scénarios utiles
au rendu de la Nuit.

---

## 1. Démo locale (aucun certificat)

```bash
npm start                 # http://localhost:2046 — contexte sécurisé par exception
npm run start:lan         # http://<IP-LAN>:2046 — pour téléphones/tablettes
```

L’IP LAN réelle est affichée au démarrage et par `GET /api/config`.
Sur une IP LAN en HTTP, Chrome accepte souvent WebRTC mais **pas** la caméra ; Safari refuse.
La poignée de main par collage manuel fonctionne toujours.

### Certificat local de confiance (option mkcert)

```bash
mkcert -install
mkcert localhost 192.168.1.42
```

Puis placez le serveur derrière Caddy/nginx (§2) avec ces fichiers.

---

## 2. Reverse proxy TLS (recommandé)

### Caddy — 3 lignes, certificats automatiques

```caddyfile
common2046.example.org {
    reverse_proxy 127.0.0.1:2046
}
```

```bash
caddy run --config Caddyfile
```

### nginx + Let's Encrypt

```nginx
server {
  listen 443 ssl http2;
  server_name common2046.example.org;

  ssl_certificate     /etc/letsencrypt/live/common2046.example.org/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/common2046.example.org/privkey.pem;

  # En-têtes raisonnables
  add_header X-Content-Type-Options nosniff;
  add_header Referrer-Policy same-origin;

  location / {
    proxy_pass http://127.0.0.1:2046;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    # Indispensable pour /ws (signalisation)
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
  }
}
```

> Sans `Upgrade`/`Connection`, la découverte en salon échoue (le WebSocket est refusé).
> La poignée de main par QR reste utilisable.

### Processus Node persistant

```bash
npm install -g pm2
pm2 start server/index.js --name common2046 -- --port=2046
pm2 save && pm2 startup
```

Ou un service systemd :

```ini
[Unit]
Description=COMMON 2046
After=network.target

[Service]
WorkingDirectory=/opt/common2046
ExecStart=/usr/bin/node server/index.js --port=2046
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```

---

## 3. Hébergement « presque gratuit »

| Besoin | Option | Remarque |
| --- | --- | --- |
| Interface seule (mode QR) | GitHub Pages, Netlify, Vercel, Cloudflare Pages (statique) | Aucun serveur : les invitations QR remplacent la découverte par salon. `#/impact` affichera « serveur hors ligne », c’est normal. |
| Interface + salon | VPS 1 vCPU ou Render/Fly/Railway (plan gratuit/minuscule) | Le relais SDP consomme quelques Ko par connexion. |
| Pas de base à prévoir | — | Les données vivent dans IndexedDB, jamais côté serveur. |

**Hébergement purement statique** : copiez `public/` tel quel. Le serveur ne sert que des
fichiers ; `npm start` reste utile en local. Vérifiez que `sw.js` est servi depuis la racine
du domaine (portée du Service Worker).

---

## 4. TURN pour les NAT restrictifs

Sur le même réseau, les candidats hôtes suffisent. Entre deux réseaux d’entreprise ou en
4G, ajoutez un TURN :

```bash
docker run -d --network=host coturn/coturn -n \
  --lt-cred-mech --user=common:motdepasse --realm=common2046.example.org \
  --min-port=49160 --max-port=49200
```

Puis dans l’application : **Réglages → Connectivité ICE**

- STUN : `stun:stun.l.google.com:19302` (ou le vôtre)
- TURN URL : `turn:turn.example.org:3478`
- Utilisateur / secret : ceux de coturn

Les liens relayés passent en **jaune** dans la topologie et sont comptés séparément
(`candidateType === 'relay'`). Rappel : un TURN coûte de la bande passante — d’où le mode
Eco qui peut l’interdire.

---

## 5. Liste de contrôle avant le rendu

- [ ] URL **HTTPS** accessible depuis un autre réseau que celui du développement.
- [ ] `/api/health` répond (`{"ok":true,...}`) sur le domaine public.
- [ ] `/ws` proxifié avec `Upgrade` (chip « signalisation » verte dans l’en-tête).
- [ ] `manifest.webmanifest` et `sw.js` servis à la racine, en `no-store` pour `sw.js`.
- [ ] Deux navigateurs distincts se voient et répliquent (`3/3`).
- [ ] Test « Débrancher la signalisation » passé sur l’URL publique.
- [ ] `LICENSE` présent et visible dans le dépôt de rendu.
- [ ] `docs/TEST-REPORT.md` à jour avec les tests réellement passés sur cette URL.

---

## 6. Dépannage

| Symptôme | Cause probable | Correctif |
| --- | --- | --- |
| « hors ligne » en boucle | `/ws` non proxifié, ou salon invalide (4–12 caractères A-Z/0-9) | vérifier `Upgrade`, relancer avec un code valide |
| Deux pairs ne se connectent pas | les deux initient (glare) ou ICE bloqué | attendre 3 s (règle d’initiateur déterministe), ajouter STUN/TURN |
| Caméra refusée | contexte non sécurisé | HTTPS, ou collage manuel |
| Service Worker absent | `sw.js` non servi à la racine ou HTTPS manquant | vérifier le scope et le certificat |
| QR illisible | payload trop dense | l’application fragmente automatiquement (≤ 900 caractères par QR) |
