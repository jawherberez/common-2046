/** Archives + Transferts views. */
import { el, badge, stat, empty, openModal, toast } from './dom.js';
import { formatBytes, formatRate, formatDuration, shortId, clamp } from '../core/util.js';
import { validateSignedArchive } from '../core/protocol.js';
import { replicationLabel } from '../core/replication.js';

function healthBars(health) {
  const wrap = el('div', {
    class: 'health__bars',
    role: 'img',
    'aria-label': `${health.confirmed} détenteur(s) confirmé(s), objectif ${health.target}`
  });
  for (let i = 0; i < health.target; i += 1) {
    const filled = i < health.confirmed;
    wrap.append(el('div', { class: `health__bar${filled ? ' is-filled' : ''}` }));
  }
  return wrap;
}

function healthBadge(health) {
  const map = {
    healthy: 'ok',
    degraded: 'warn',
    fragile: 'warn',
    critical: 'bad'
  };
  return badge(replicationLabel(health.state), map[health.state] || '');
}

export async function publishFiles(app, files) {
  const list = [...files];
  if (!list.length) return;
  const buttonIds = [];
  for (const file of list) {
    app.toast(`Indexation de « ${file.name} »…`);
    try {
      const record = await app.mesh.transfer.publishFile(file, {
        mime: file.type || 'application/octet-stream',
        title: file.name.replace(/\.[^.]+$/, ''),
        artist: app.state.identity?.label || 'Anonyme'
      });
      app.toast(`« ${record.title} » publié · ${formatBytes(record.size)} · ${record.chunkCount} chunks`);
    } catch (error) {
      app.toast(`Échec : ${error?.message || error}`, 'error');
    }
  }
  buttonIds.length = 0;
  await app.refreshArchives();
  app.render();
}

function noteComposer(app) {
  const title = el('input', { type: 'text', placeholder: 'Titre de la note', maxLength: 120 });
  const artist = el('input', { type: 'text', placeholder: 'Auteur / artiste', maxLength: 80, value: app.state.identity?.label || '' });
  const year = el('input', { type: 'number', min: 1900, max: 2200, value: new Date().getFullYear() });
  const description = el('textarea', { placeholder: 'Notice, contexte, légende…', maxLength: 2000 });
  const body = el('textarea', { placeholder: 'Contenu texte de l’archive…', maxLength: 40000, style: { minHeight: '140px' } });
  const submit = el('button', { class: 'btn btn--primary', type: 'button', text: 'Publier la note' });

  submit.addEventListener('click', async () => {
    if (!body.value.trim()) {
      toast('Le contenu est vide', 'warn');
      return;
    }
    submit.disabled = true;
    try {
      const blob = new Blob([body.value], { type: 'text/plain;charset=utf-8' });
      const buffer = await blob.arrayBuffer();
      await app.mesh.transfer.publishBuffer(buffer, {
        title: title.value || 'Note sans titre',
        artist: artist.value || 'Anonyme',
        year: Number(year.value),
        description: description.value,
        mime: 'text/plain'
      });
      toast('Note publiée et répliquée');
      modal.close();
      await app.refreshArchives();
      app.render();
    } catch (error) {
      toast(`Échec : ${error?.message || error}`, 'error');
    } finally {
      submit.disabled = false;
    }
  });

  const modal = openModal({
    title: 'Nouvelle note d’archive',
    body: el('div', {}, [
      el('div', { class: 'field' }, [el('label', { text: 'Titre' }), title]),
      el('div', { class: 'grid grid--2' }, [
        el('div', { class: 'field' }, [el('label', { text: 'Auteur' }), artist]),
        el('div', { class: 'field' }, [el('label', { text: 'Année' }), year])
      ]),
      el('div', { class: 'field' }, [el('label', { text: 'Description' }), description]),
      el('div', { class: 'field' }, [el('label', { text: 'Contenu' }), body]),
      el('p', { class: 'section-note', text: 'La note est hachée (SHA-256), fragmentée puis répliquée sur les pairs connectés.' }),
      submit
    ])
  });
}

async function showDetails(app, view) {
  const { record, health } = view;
  const verification = await validateSignedArchive(record);
  const rows = [
    ['Identifiant (SHA-256)', record.id],
    ['Titre', record.title],
    ['Auteur / artiste', record.artist],
    ['Année', String(record.year ?? '—')],
    ['Type MIME', record.mime],
    ['Taille', `${formatBytes(record.size)} (${record.size} octets)`],
    ['Chunks', `${record.chunkCount} × ${formatBytes(record.chunkSize)}`],
    ['Version', String(record.version)],
    ['Auteur (pair)', record.author],
    ['Créé', new Date(record.createdAt).toLocaleString('fr-FR')],
    ['Mis à jour', new Date(record.updatedAt).toLocaleString('fr-FR')],
    ['Signature', verification.ok ? 'valide (ECDSA P-256)' : `invalide : ${verification.reason}`],
    ['Détenteurs confirmés', `${health.confirmed} pour une cible de ${health.target} (${health.holders.join(', ') || 'aucun pair'})`]
  ];
  const table = el('table', {}, [
    el('tbody', {}, rows.map(([k, v]) => el('tr', {}, [el('th', { text: k, scope: 'row' }), el('td', { class: 'mono', text: v })])))
  ]);
  openModal({
    title: record.title,
    wide: true,
    body: el('div', {}, [
      el('p', { text: record.description || 'Aucune description.' }),
      el('div', { class: 'table-wrap' }, [table]),
      el('p', { class: 'section-note', text: 'La signature couvre tous les champs du manifeste. Un chunk dont le hachage diffère est refusé avant stockage.' })
    ])
  });
}

export async function previewArchive(app, view) {
  const { record } = view;
  const blob = await app.mesh.transfer.assemble(record.id);
  if (!blob) {
    toast('Archive incomplète : lancez d’abord la récupération', 'warn');
    return;
  }
  const url = URL.createObjectURL(blob);
  const safeUrl = url;
  const body = el('div');
  if (record.mime.startsWith('text/')) {
    const text = await blob.text();
    body.append(el('pre', { class: 'log', text, style: { maxHeight: '52vh' } }));
  } else if (record.mime.startsWith('image/')) {
    body.append(el('img', { src: safeUrl, alt: record.title, style: { maxWidth: '100%', borderRadius: '10px' } }));
  } else if (record.mime.startsWith('video/')) {
    body.append(el('video', { src: safeUrl, controls: true, playsInline: true, style: { width: '100%', borderRadius: '10px' } }));
  } else if (record.mime.startsWith('audio/')) {
    body.append(el('audio', { src: safeUrl, controls: true, style: { width: '100%' } }));
  } else if (record.mime === 'application/pdf') {
    body.append(el('iframe', { src: safeUrl, title: record.title, style: { width: '100%', height: '60vh', border: '0', borderRadius: '10px' } }));
  } else {
    body.append(el('p', { text: 'Aperçu indisponible pour ce type. Utilisez le téléchargement.' }));
  }
  const modal = openModal({
    title: record.title,
    wide: true,
    body,
    onClose: () => URL.revokeObjectURL(url)
  });
  body.append(
    el('div', { class: 'btn-row', style: { marginTop: '12px' } }, [
      el('a', { class: 'btn btn--sm', href: safeUrl, download: `${record.title}.bin`, text: 'Télécharger' }),
      el('button', { class: 'btn btn--sm btn--ghost', type: 'button', text: 'Fermer', on: { click: () => modal.close() } })
    ])
  );
}

function archiveCard(app, view) {
  const { record, health, localComplete, localChunks } = view;
  const actions = el('div', { class: 'card__foot' });

  if (localComplete) {
    actions.append(
      el('button', {
        class: 'btn btn--sm',
        type: 'button',
        text: 'Ouvrir',
        on: { click: () => previewArchive(app, view) }
      })
    );
  } else {
    actions.append(
      el('button', {
        class: 'btn btn--sm btn--primary',
        type: 'button',
        text: `Récupérer (${localChunks}/${record.chunkCount})`,
        on: {
          click: async (event) => {
            event.currentTarget.disabled = true;
            event.currentTarget.textContent = 'Récupération…';
            try {
              await app.mesh.transfer.pullArchive(record.id, { reason: 'user' });
              app.toast('Récupération lancée depuis les pairs disponibles');
              app.navigate('#/transfers');
            } catch (error) {
              toast(error.message, 'error');
              event.currentTarget.disabled = false;
            }
          }
        }
      })
    );
  }

  actions.append(
    el('button', {
      class: 'btn btn--sm btn--ghost',
      type: 'button',
      text: 'Répliquer',
      title: 'Annoncer cette archive et demander des replicas aux pairs',
      on: {
        click: async (event) => {
          event.currentTarget.disabled = true;
          await app.mesh.broadcast('archive-announce', { record }, { ttl: 2 });
          await app.mesh.transfer.broadcastAck(record.id);
          toast('Annonce de réplication envoyée');
          setTimeout(() => {
            event.currentTarget.disabled = false;
          }, 1200);
        }
      }
    }),
    el('button', {
      class: 'btn btn--sm btn--ghost',
      type: 'button',
      text: 'Détails',
      on: { click: () => showDetails(app, view) }
    })
  );

  const card = el('article', { class: 'card' }, [
    el('div', { class: 'card__meta' }, [
      badge(record.mime.split('/')[0], 'info'),
      el('span', { text: formatBytes(record.size) }),
      el('span', { text: `${record.chunkCount} chunks` })
    ]),
    el('h3', { class: 'card__title', text: record.title }),
    el('p', { class: 'card__meta', text: `${record.artist} · ${record.year}` }),
    record.description ? el('p', { class: 'card__desc', text: record.description }) : null,
    el('div', { class: 'health' }, [
      healthBars(health),
      el('span', { text: `${health.confirmed} détenteur(s) · cible ${health.target}` })
    ]),
    el('div', { class: 'card__meta' }, [
      healthBadge(health),
      localComplete ? badge('local', 'ok') : badge(`${localChunks}/${record.chunkCount} local`, 'warn'),
      el('span', { text: `v${record.version}` })
    ]),
    actions
  ]);
  return card;
}

export function renderArchives(app) {
  const archives = app.state.archives || [];
  const totalBytes = archives.reduce((sum, v) => sum + (v.record.size || 0), 0);
  const healthy = archives.filter((v) => v.health.confirmed >= v.health.target).length;

  const input = el('input', { type: 'file', multiple: true, 'aria-label': 'Choisir des fichiers à archiver' });
  const drop = el('label', { class: 'dropzone', tabindex: 0 }, [
    el('strong', { text: 'Déposer un fichier' }),
    el('span', { text: 'Texte, image, PDF, vidéo, audio — haché, découpé et répliqué entre navigateurs' }),
    input
  ]);
  const pick = () => input.click();
  drop.addEventListener('click', (event) => {
    if (event.target !== input) pick();
  });
  drop.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      pick();
    }
  });
  drop.addEventListener('dragover', (event) => {
    event.preventDefault();
    drop.classList.add('is-drag');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('is-drag');
    publishFiles(app, event.dataTransfer.files);
  });
  input.addEventListener('change', () => publishFiles(app, input.files));

  const composeBtn = el('button', { class: 'btn', type: 'button', text: 'Écrire une note', on: { click: () => noteComposer(app) } });
  const labBtn = el('button', { class: 'btn btn--ghost', type: 'button', text: 'P2P LAB', on: { click: () => app.navigate('#/lab') } });

  return el('div', {}, [
    el('div', { class: 'view-head' }, [
      el('div', {}, [
        el('p', { class: 'eyebrow', text: 'collection distribuée' }),
        el('h1', { text: 'Archives du COMMON' }),
        el('p', {
          text:
            'Chaque archive est identifiée par son empreinte SHA-256, signée par son auteur et répliquée sur trois pairs distincts quand le réseau le permet. Aucune copie ne transite par le serveur.'
        })
      ]),
      el('div', { class: 'btn-row' }, [composeBtn, labBtn])
    ]),
    el('div', { class: 'stats', style: { marginBottom: '16px' } }, [
      stat({ label: 'Archives connues', value: String(archives.length), note: `${formatBytes(totalBytes)} de contenu` }),
      stat({ label: 'Réplication saine', value: `${healthy}/${archives.length || 0}`, note: '3 replicas confirmés', tone: healthy && healthy === archives.length ? 'good' : '' }),
      stat({ label: 'Pairs connectés', value: String(app.state.stats?.degree ?? 0), note: `limite ${app.state.profile?.maxDegree ?? '—'}`, tone: app.state.stats?.degree ? 'good' : '' }),
      stat({ label: 'Débit sortant', value: formatRate(app.state.stats?.rateOut || 0), note: formatRate(app.state.stats?.rateIn || 0) + ' entrant' })
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [
        el('h2', { text: 'Dépôt' }),
        el('p', { class: 'panel__hint', text: `Taille max locale : ${Math.round(app.mesh.transfer.maxFileBytes / 1048576)} Mo · chunks de ${formatBytes(app.state.profile?.chunkSize || 65536)}` })
      ]),
      el('div', { class: 'grid grid--2' }, [
        el('div', {}, [drop]),
        el('div', {}, [
          el('p', { class: 'panel__hint' }, [
            'Le fichier est lu localement, haché en SHA-256, découpé en chunks et stocké dans IndexedDB. ',
            el('strong', { text: 'Le serveur ne voit jamais son contenu.' })
          ]),
          el('p', { class: 'section-note', text: 'Un fichier déposé hors ligne reste en attente : l’annonce part automatiquement dès qu’un pair se connecte.' })
        ])
      ])
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [
        el('h2', { text: `${archives.length} archive${archives.length > 1 ? 's' : ''}` }),
        el('span', { class: 'badge badge--ok', text: app.state.storeMode === 'memory' ? 'stockage mémoire' : 'IndexedDB' })
      ]),
      archives.length
        ? el('div', { class: 'archives' }, archives.map((view) => archiveCard(app, view)))
        : empty({
            title: 'Aucune archive locale',
            message: 'Déposez un fichier ou écrivez une note : elle sera répliquée vers les pairs connectés.'
          })
    ])
  ]);
}

export function renderTransfers(app) {
  const transfers = app.state.transfers || [];
  const active = transfers.filter((t) => !['complete', 'corrupt'].includes(t.status));
  const done = transfers.filter((t) => ['complete', 'corrupt'].includes(t.status));

  const row = (t) => {
    const pct = t.total ? clamp(t.have / t.total, 0, 1) : 0;
    return el('div', { class: 'transfer' }, [
      el('div', { class: 'transfer__head' }, [
        el('span', { class: 'transfer__title', text: t.title }),
        el('span', { class: 'transfer__meta' }, [
          el('span', { text: `${t.have}/${t.total} chunks` }),
          el('span', { text: formatBytes(t.bytes) }),
          el('span', { text: formatRate(t.rate) }),
          el('span', { text: `${t.sources.length} source(s)` })
        ])
      ]),
      el('div', {
        class: `progress${t.status !== 'complete' && t.status !== 'corrupt' && pct < 1 ? ' is-active' : ''}`
      }, [el('span', { style: { width: `${pct * 100}%` } })]),
      el('div', { class: 'transfer__meta', style: { marginTop: '6px' } }, [
        badge(t.status === 'complete' ? 'terminé' : t.status === 'waiting-source' ? 'en attente de source' : t.status === 'corrupt' ? 'corrompu' : t.status, t.status === 'complete' ? 'ok' : t.status === 'corrupt' ? 'bad' : 'warn'),
        t.completedAt ? el('span', { text: `en ${formatDuration(t.completedAt - t.startedAt)}` }) : el('span', { text: `${Math.round(pct * 100)} %` }),
        el('span', { text: t.sources.map((s) => shortId(s)).join(', ') || '—' })
      ])
    ]);
  };

  return el('div', {}, [
    el('div', { class: 'view-head' }, [
      el('div', {}, [
        el('p', { class: 'eyebrow', text: 'flux pair à pair' }),
        el('h1', { text: 'Transferts' }),
        el('p', {
          text:
            'Les chunks sont demandés simultanément à plusieurs détenteurs, vérifiés un par un (SHA-256) puis stockés. Une coupure reprend au chunk manquant.'
        })
      ]),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn btn--ghost', type: 'button', text: 'Actualiser', on: { click: () => app.refresh() } })
      ])
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [el('h2', { text: 'En cours' }), el('span', { class: 'badge', text: `${active.length}` })]),
      active.length ? active.map(row) : empty({ title: 'Aucun transfert actif', message: 'Lancez « Récupérer » sur une archive partielle ou attendez une réplication.' })
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [el('h2', { text: 'Historique de session' })]),
      done.length ? done.map(row) : empty({ title: 'Rien à afficher', message: 'Les transferts terminés apparaissent ici avec leur débit réel.' })
    ]),
    el('div', { class: 'panel' }, [
      el('h2', { text: 'File hors-ligne' }),
      el('p', { class: 'panel__hint', text: 'Opérations mises en attente faute de pairs : elles sont rejouées à la reconnexion.' }),
      el('div', { id: 'pending-list' }, [el('p', { class: 'panel__hint', text: 'Chargement…' })])
    ])
  ]);
}
