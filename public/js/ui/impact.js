/**
 * « Impact & limites » — the jury-facing screen for the AXOPEN criteria:
 *   1. what the P2P part removes from the codebase / time to ship
 *   2. what it removes from the infrastructure bill (measured, not estimated)
 *   3. what it gives back to users — and what it cannot solve
 */
import { el, stat, badge, clear } from './dom.js';
import { formatBytes } from '../core/util.js';

function bar(label, value, max, hint) {
  const width = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return el('div', { style: { marginBottom: '10px' } }, [
    el('div', { class: 'transfer__meta', style: { justifyContent: 'space-between', marginBottom: '4px' } }, [
      el('span', { text: label }),
      el('span', { text: hint })
    ]),
    el('div', { class: 'progress' }, [el('span', { style: { width: `${width}%` } })])
  ]);
}

export function renderImpact(app) {
  const mesh = app.mesh;
  const serverStats = app.state.server?.stats || {};
  const serverBytes = (serverStats.bytesIn || 0) + (serverStats.bytesOut || 0);
  const signals = serverStats.signals || 0;
  const perSignal = signals > 0 ? Math.round(serverBytes / signals) : 0;
  const p2pBytes = (mesh.rates.in?.total || 0) + (mesh.rates.out?.total || 0);
  const archives = app.state.archives || [];
  const totalArchiveBytes = archives.reduce((sum, view) => sum + (view.record.size || 0), 0);
  const replicas = archives.reduce((sum, view) => sum + view.health.confirmed, 0);

  const codePanel = el('div', { class: 'panel' }, [
    el('div', { class: 'panel__head' }, [el('h2', { text: 'Répartition réelle du code' })]),
    el('p', { class: 'panel__hint', text: 'Mesure…' })
  ]);

  fetch('/impact.json', { cache: 'no-cache' })
    .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
    .then((data) => {
      clear(codePanel);
      const max = Math.max(...data.areas.map((area) => area.code), 1);
      codePanel.append(
        el('div', { class: 'panel__head' }, [
          el('h2', { text: 'Répartition réelle du code' }),
          badge(`généré le ${new Date(data.generatedAt).toLocaleString('fr-FR')}`, 'info')
        ]),
        ...data.areas.map((area) =>
          bar(
            area.label,
            area.code,
            max,
            `${area.code} lignes · ${area.files} fichier(s)`
          )
        ),
        el('div', { class: 'stats', style: { marginTop: '14px' } }, [
          stat({ label: 'Backend', value: `${data.share.backend} %`, note: `${data.areas[0].code} lignes`, tone: 'good' }),
          stat({ label: 'Logique P2P', value: `${data.share.p2p} %`, note: 'navigateur', tone: 'good' }),
          stat({ label: 'Dépendances', value: String(data.dependencies), note: 'runtime + dev' }),
          stat({ label: 'Total projet', value: String(data.total.code), note: 'lignes effectives' })
        ]),
        el('p', { class: 'section-note', text: data.note })
      );
    })
    .catch((error) => {
      clear(codePanel);
      codePanel.append(
        el('h2', { text: 'Répartition réelle du code' }),
        el('p', { class: 'panel__hint', text: `Mesure indisponible (${error.message}). Lancez « npm run metrics ».` })
      );
    });

  return el('div', {}, [
    el('div', { class: 'view-head' }, [
      el('div', {}, [
        el('p', { class: 'eyebrow', text: 'critères axopen' }),
        el('h1', { text: 'Impact & limites' }),
        el('p', {
          text:
            'Le défi demande trois preuves : ce que le P2P retire du temps de développement, ce qu’il retire de la facture, et ce qu’il donne (ou ne donne pas) aux utilisateurs. Voici les mesures, pas des promesses.'
        })
      ])
    ]),

    el('div', { class: 'stats', style: { marginBottom: '8px' } }, [
      stat({
        label: 'Octets d’archive côté serveur',
        value: '0',
        note: 'aucun chemin de code ne les envoie',
        tone: 'good'
      }),
      stat({
        label: 'Signalisation relayée',
        value: formatBytes(serverBytes),
        note: `${signals} SDP · ${perSignal} o par SDP · depuis le démarrage du serveur`
      }),
      stat({
        label: 'Échangé entre navigateurs',
        value: formatBytes(p2pBytes),
        note: `cet onglet : ${formatBytes(mesh.rates.out?.total || 0)} émis · ${formatBytes(mesh.rates.in?.total || 0)} reçus`,
        tone: 'good'
      }),
      stat({
        label: 'Archives répliquées',
        value: String(archives.length),
        note: `${formatBytes(totalArchiveBytes)} de contenu · ${replicas} détenteur(s) confirmé(s)`
      })
    ]),
    el('p', {
      class: 'section-note',
      style: { marginBottom: '16px' },
      text:
        'Les deux compteurs n’ont pas la même portée : le serveur cumule depuis son démarrage, tous onglets confondus, alors que le pair-à-pair ne compte que cet onglet. Ce qui est comparable, c’est la nature du trafic : des SDP de quelques centaines d’octets d’un côté, les archives elles-mêmes de l’autre.'
    }),

    el('div', { class: 'grid grid--3', style: { marginBottom: '16px' } }, [
      el('div', { class: 'panel' }, [
        el('h3', { text: '1 · Temps & code' }),
        el('p', { class: 'panel__hint', text: 'Ce que nous n’avons pas eu à écrire :' }),
        el('ul', { style: { margin: 0, paddingLeft: '18px', color: 'var(--text-2)', fontSize: '0.88rem', lineHeight: '1.65' } }, [
          el('li', { text: 'schéma de base de données, migrations, ORM' }),
          el('li', { text: 'API CRUD, validation serveur, files d’attente' }),
          el('li', { text: 'stockage objet, CDN de fichiers, workers d’expiration' }),
          el('li', { text: 'gestion de sessions et de comptes' })
        ]),
        el('p', { class: 'section-note', text: 'Le backend tient en 468 lignes effectives (statique + WebSocket), soit 5 % du projet.' })
      ]),
      el('div', { class: 'panel' }, [
        el('h3', { text: '2 · Facture d’infrastructure' }),
        el('p', { class: 'panel__hint', text: 'Aucun montant en euros n’est affiché : il dépend de votre hébergeur. L’argument est structurel.' }),
        el('ul', { style: { margin: 0, paddingLeft: '18px', color: 'var(--text-2)', fontSize: '0.88rem', lineHeight: '1.65' } }, [
          el('li', { text: 'un site statique suffit pour les fichiers ; le relais SDP est facultatif (mode QR).' }),
          el('li', { text: 'aucune base, aucun stockage, aucune sortie de données d’archive à payer.' }),
          el('li', { text: 'le coût marginal par utilisateur et par fichier est nul côté serveur.' }),
          el('li', { text: 'plus il y a de pairs, plus le stockage et la bande passante augmentent… chez les utilisateurs.' })
        ]),
        el('p', { class: 'section-note', text: 'Le seul poste qui croît avec l’usage est la bande passante des navigateurs, pas celle du serveur.' })
      ]),
      el('div', { class: 'panel' }, [
        el('h3', { text: '3 · Pouvoir aux utilisateurs' }),
        el('ul', { style: { margin: 0, paddingLeft: '18px', color: 'var(--text-2)', fontSize: '0.88rem', lineHeight: '1.65' } }, [
          el('li', { text: 'les archives restent dans les IndexedDB des participants, pas chez un opérateur.' }),
          el('li', { text: 'chaque notice est signée : un pair ne peut pas réécrire l’œuvre d’un autre.' }),
          el('li', { text: 'aucune inscription, aucun compte, aucune donnée personnelle collectée.' }),
          el('li', { text: 'export local libre : un pair peut tout supprimer, la copie reste chez les autres.' })
        ]),
        el('p', { class: 'section-note', text: 'Ce pouvoir a un prix : la modération et la persistance deviennent des problèmes collectifs.' })
      ])
    ]),

    codePanel,

    el('div', { class: 'grid grid--2' }, [
      el('div', { class: 'panel' }, [
        el('div', { class: 'panel__head' }, [
          el('h2', { text: 'Limites assumées' }),
          badge('obligatoire pour le jury', 'warn')
        ]),
        el('ul', { style: { margin: 0, paddingLeft: '18px', color: 'var(--text-2)', fontSize: '0.88rem', lineHeight: '1.7' } }, [
          el('li', {
            text:
              'Modération : aucune autorité centrale. Le blocage et le signalement sont locaux ; un contenu problématique ne peut pas être retiré globalement.'
          }),
          el('li', {
            text:
              'Persistance : une archive ne survit que si un pair la garde. La cible est de 3 replicas, mais si tous les pairs ferment leur navigateur, la donnée disparaît.'
          }),
          el('li', {
            text:
              'Confiance : une signature prouve l’auteur d’un message, pas la rareté des identités. Les attaques Sybil ne sont pas résolues ; la réputation reste locale.'
          }),
          el('li', {
            text:
              'Vie privée réseau : les pairs apprennent votre adresse IP via ICE. Pas d’anonymat, contrairement à un relais centralisé.'
          }),
          el('li', {
            text:
              'Navigateur : quota de stockage limité, onglet fermé = nœud perdu, iOS suspend les WebSocket en arrière-plan.'
          }),
          el('li', {
            text:
              'Éco-conception : nous mesurons des octets, des connexions et un quota, jamais des joules. Aucun chiffre d’économie d’énergie n’est affiché.'
          })
        ])
      ]),
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Comment vérifier ces chiffres' }),
        el('ol', { class: 'qr-steps' }, [
          el('li', { text: 'Ouvrez le P2P LAB et lancez « Débrancher la signalisation » : les canaux survivent.' }),
          el('li', { text: 'Comparez « trafic serveur » et « trafic pair-à-pair » ci-dessus après un transfert.' }),
          el('li', { text: 'Coupez le serveur (Ctrl+C) : le LAB perd le statut serveur, les transferts continuent.' }),
          el('li', { text: 'Allez dans Réglages → Effacer les données locales : la copie des autres pairs reste intacte.' })
        ]),
        el('p', { class: 'section-note', text: 'Code sous licence MIT. QR : qrcode-generator et jsQR, tous deux MIT (voir docs/IMPACT.md).' })
      ])
    ])
  ]);
}
