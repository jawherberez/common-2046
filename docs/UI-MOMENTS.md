# UI/UX — ce qui a été repris de `guanmo-ai/ui-moments`

[UI Moments](https://github.com/guanmo-ai/ui-moments) (观默 / Guanmo, **MIT**) est une galerie
de 144 interactions originales + 90 démos de composants : interrupteurs à encre, cadran à
crans, maintien pour confirmer, barres de progression marée, boutons de copie, etc.

**Ce n’est pas une dépendance de ce projet.** Le dépôt est une galerie de démonstrations
(build Node + Playwright), pas une bibliothèque importable : l’intégrer tel quel aurait
ajouté un bundler, des dizaines de fichiers et des polices — contraire à l’invariant
« 0 dépendance, sans build » de COMMON / 2046.

Ce qui a été fait : **trois interactions reprises comme direction de conception, réécrites
en CSS/JS natif** dans notre identité (aucun code upstream copié, aucun asset vendorisé).

| Œuvre source (lien) | Adaptation ici | Où |
| --- | --- | --- |
| [Hold to Confirm](https://github.com/guanmo-ai/ui-moments/blob/main/gallery/works.js) — maintenir pour valider une action destructive | « Effacer les données locales » ne part plus sur un clic : 900 ms de maintien, jauge de remplissage, clavier (Espace/Entrée), annulation au relâchement ou à la sortie du bouton | `public/js/ui/lab.js` (`holdToConfirm`), `app.css` (`.btn--hold`) |
| [Tide Progress](https://github.com/guanmo-ai/ui-moments/blob/main/gallery/works.js) — la barre garde sa valeur, une houle signale l’activité | Les transferts en cours portent `.progress.is-active` : une houle traverse le remplissage. La largeur reste **la mesure exacte**, la houle n’ajoute aucune donnée | `public/js/ui/views.js`, `app.css` (`@keyframes tide`) |
| [Copy Button](https://github.com/guanmo-ai/ui-moments/blob/main/gallery/works.js) — confirmation sur le bouton lui-même | « Copier » devient « Copié ✓ » pendant 1,6 s, avec état visuel et `aria-live`, sans dépendre du toast | `public/js/ui/qr.js` (`flashCopied`) |

## Règles conservées de la galerie

- **Le mouvement ne porte jamais l’information.** La barre reste une mesure ; la houle ne
  fait que confirmer qu’un transfert est actif. Aucun chiffre n’est animé pour suggérer une
  valeur qui n’existe pas.
- **Le clavier est un chemin de première classe** : le maintien fonctionne à Espace/Entrée,
  le relâchement et Échap annulent — un maintien souris n’aurait pas été acceptable seul.
- **`prefers-reduced-motion` reste souverain** : la règle globale de `app.css` neutralise
  `tide` (durée 0,001 ms) ; le maintien de 900 ms, lui, est un délai de sécurité, pas une
  animation, donc il est conservé.

## Contrainte supplémentaire propre à ce projet

Toute couleur ou interaction ajoutée doit respecter le contrat de contraste de
[`tests/contrast.test.js`](../tests/contrast.test.js) : descriptions à **≥ 7:1**, surfaces
opaques, tailles plancher. C’est pour cette raison que les œuvres retenues sont des
interactions de **structure et de feedback**, pas des effets de transparence ou de flou
(verre dépoli, halos) qui dégraderaient la lisibilité du texte.

## Licences

- UI Moments — MIT, © 观默 (Guanmo). Référence de conception, aucun fichier redistribué.
- Voir aussi `plugins/djosibug/` (outillage agent, MIT) et le reste des crédits dans
  [`LICENSE`](../LICENSE).
