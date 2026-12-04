# AGENTS.md — COMMON / 2046

Instructions pour tout agent qui travaille dans ce dépôt.

## Commandes

```bash
npm start            # prestart: métriques → serveur :2046
npm test             # 36 tests : logique, serveur, contraste
npm run test:e2e     # 15 scénarios navigateur réels (Chrome/Edge via CDP)
npm run metrics      # régénère public/impact.json
npm run check        # node --check serveur + tests
```

## Invariants à ne pas casser

1. **Le serveur ne voit jamais un octet d’archive.** (Idem pour les trackers WebTorrent publics
   utilisés en hébergement statique : ils ne voient que des SDP.) `server/index.js` sert des fichiers
   statiques, tient une `Map` de salons en mémoire et relaie des SDP. Aucune route, aucun
   buffer, aucun log ne doit contenir un contenu d’archive.
2. **Zéro dépendance** (`dependencies` et `devDependencies` vides). Les seules ressources
   tierces sont `public/vendor/qrcode.js` et `public/vendor/jsQR.js` (MIT).
3. **Aucune statistique inventée.** Pas de chiffre d’économie d’énergie, pas de prix
   d’hébergement, pas de « temps de développement économisé ». Tout affichage doit
   provenir d’une mesure (`getStats()`, pings, accusés, IndexedDB, `/api/health`) ou d’un
   comptage réel (`scripts/metrics.js`).
4. **Un test ne passe que s’il a tourné.** Pas de `skip` déguisé, pas d’assertion affaiblie
   pour faire vert. Si un prérequis manque (caméra, TURN, appareil), le test échoue
   explicitement ou le point est listé dans `docs/TEST-REPORT.md` §7.
5. **Copie en français**, ton sobre, pas d’emoji dans l’interface.

## Règles UI/UX (verrouillées par `tests/contrast.test.js`)

Le point faible historique de cette identité sombre était la **lisibilité des
descriptions** : petites, grises, posées sur des surfaces translucides au-dessus d’un halo
radial. Ne réintroduisez pas ces trois causes.

| Élément | Token | Minimum |
| --- | --- | --- |
| Descriptions d’archives, notes de section, étapes | `--text-2` | **7:1 (AAA)** |
| Métadonnées, libellés, hints | `--muted` | **4,5:1 (AA)** |
| Titres | `--mint` | 7:1 |
| Accents / eyebrow | `--green`, `--green-dim` | 4,5:1 |

- Les surfaces de lecture (`.card`, `.panel`, `.stat`, `.chip`) sont **opaques**
  (`--surface`, `--surface-2`) : jamais de `rgba()` derrière du texte.
- Taille de description ≥ **0.9rem**, `line-height` ≥ 1,6, largeur ≤ 68 caractères.
- Ajouter une couleur = l’ajouter aux paires du test de contraste. Pas de gris codé en dur
  (`#b3cec2` a été supprimé pour cette raison).
- Les vues se re-rendent périodiquement : un état d’interface purement local (dépliage,
  onglet) doit vivre dans `app.state`, sinon il se réinitialise.

## Interactions (référence : `guanmo-ai/ui-moments`)

La galerie [UI Moments](https://github.com/guanmo-ai/ui-moments) (MIT) sert de référence
d’interaction ; elle n’est **pas** une dépendance et aucun de ses fichiers n’est copié.
Trois œuvres sont adaptées en natif : `Hold to Confirm` (maintien avant une action
destructive), `Tide Progress` (houle sur un transfert actif), `Copy Button` (confirmation
sur place). Détail et licences : `docs/UI-MOMENTS.md`.

Règles à respecter pour toute nouvelle interaction :

- **le mouvement ne porte jamais l’information** : une barre reste une mesure, une
  animation ne suggère jamais une valeur qui n’existe pas ;
- **clavier d’abord** : tout geste souris/tactile a un équivalent clavier (Espace/Entrée)
  et une sortie (Échap, `blur`, `pointerleave`) ;
- **`prefers-reduced-motion`** : la règle globale de `app.css` neutralise toute animation ;
  un délai de sécurité (maintien 900 ms) est conservé, une décoration non ;
- pas d’effet de verre/flou/transparence derrière du texte — le contrat de contraste passe
  avant l’esthétique.

## Plugin d’agent : `djosibug`

Le plugin [jawherberez/djosibug](https://github.com/jawherberez/djosibug) (v0.2.1, MIT) est
vendorisé ici :

- `plugins/djosibug/` — skills et fichiers upstream, byte-for-byte, licences incluses ;
- `.agents/plugins/marketplace.json` — marketplace local pointant sur ce dossier.

Installation depuis l’amont (si vous préférez la version suivie) :

```bash
codex plugin marketplace add jawherberez/djosibug
codex plugin add djosibug@djosibug
```

### Quels skills utiliser ici

| Situation | Skill |
| --- | --- |
| Choisir une interface, comparer des mises en page | `plugins/djosibug/skills/prototype/UI.md` |
| Diagnostiquer une régression | `skills/systematic-debugging`, `skills/diagnosing-bugs` |
| Relire une modification | `skills/code-review`, `skills/receiving-code-review` |
| Terminer une tâche | `skills/verification-before-completion` |
| Écrire un test d’abord | `skills/tdd`, `skills/test-driven-development` |

La méthode `prototype/UI.md` : sur une route **existante**, proposer 3 variantes
structurellement différentes (pas des recoloriages), commutables par `?variant=`, avec une
barre flottante ; on garde la gagnante, on jette les autres et **on ne livre jamais le
sélecteur**. C’est la méthode appliquée pour arbitrer les écrans Archives et Impact.

### Ce que le plugin n’est pas

- Ce n’est **pas** une dépendance applicative : rien n’est importé par le navigateur, le
  dossier vit hors de `public/` et n’est jamais servi, ni compté dans `public/impact.json`.
- `.mcp.json` déclare Playwright MCP (`npx @playwright/mcp`) et GitHub MCP
  (`GITHUB_MCP_TOKEN`). Les deux sont **optionnels** : les skills packagés fonctionnent
  sans eux, et les tests de ce projet pilotent Chrome en CDP directement, sans Playwright.
