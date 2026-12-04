/** Réseau, Sécurité, P2P LAB et Réglages. */
import { el, badge, stat, empty, openModal, toast } from './dom.js';
import { TopologyView } from './topology.js';
import { formatBytes, formatRate, formatDuration, shortId, formatPercent } from '../core/util.js';
import { ECO_MODES, HONEST_NOTE, MODE_IDS } from '../core/eco.js';
import { REPLICA_TARGET } from '../core/replication.js';

function topologyPanel(app, { height } = {}) {
  // Reuse the live canvas across re-renders so the animation never restarts.
  const canvas = app.topologyView?.canvas || el('canvas', { role: 'img', 'aria-label': 'Topologie du réseau pair à pair' });
  const wrap = el('div', { class: 'topology' }, [
    canvas,
    el('div', { class: 'topology__legend' }, [
      el('span', {}, [el('i', { class: 'legend-direct' }), 'direct']),
      el('span', {}, [el('i', { class: 'legend-relay' }), 'relais (TURN)']),
      el('span', {}, [el('i', { class: 'legend-observed' }), 'vu par un pair'])
    ])
  ]);
  if (height) wrap.style.height = `${height}px`;
  requestAnimationFrame(() => {
    if (app.topologyView && app.topologyView.canvas === canvas) {
      app.topologyView.setData(app.state.topology || { nodes: [], edges: [], observed: [] });
      app.topologyView.resize();
      return;
    }
    const view = new TopologyView(canvas, {
      onSelect: (peerId) => {
        const peer = (app.state.peers || []).find((p) => p.id === peerId);
        if (!peer) return;
        const rows = [
          ['Identifiant', peer.id],
          ['Étiquette', peer.label || '—'],
          ['État', peer.state],
          ['Sens', peer.direction === 'out' ? 'sortant' : 'entrant'],
          ['RTT mesuré', peer.rttMs === null ? 'en mesure' : `${peer.rttMs} ms`],
          ['Qualité', formatPercent(peer.quality)],
          ['Chemin', peer.relayed ? 'relayé (TURN)' : `direct (${peer.remoteCandidate || 'host'})`],
          ['Octets émis', formatBytes(peer.bytesSent)],
          ['Octets reçus', formatBytes(peer.bytesReceived)],
          ['Silence', `${Math.round(peer.silentMs)} ms`]
        ];
        const table = el('table', {}, [
          el(
            'tbody',
            {},
            rows.map(([k, v]) => el('tr', {}, [el('th', { scope: 'row', text: k }), el('td', { class: 'mono', text: String(v) })]))
          )
        ]);
        openModal({
          title: `Pair ${shortId(peer.id)}`,
          body: el('div', { class: 'table-wrap' }, [table]),
          actions: [
            el('button', {
              class: 'btn btn--danger',
              type: 'button',
              text: 'Simuler une panne',
              on: {
                click: async () => {
                  await app.mesh.failPeer(peer.id).catch((error) => toast(error.message, 'error'));
                  app.refresh();
                }
              }
            }),
            el('button', {
              class: 'btn',
              type: 'button',
              text: 'Bloquer',
              on: {
                click: async () => {
                  await app.mesh.blockPeer(peer.id);
                  toast('Pair bloqué');
                  app.refresh();
                }
              }
            })
          ]
        });
      }
    });
    view.setData(app.state.topology || { nodes: [], edges: [], observed: [] });
    app.topologyView = view;
    app.onViewCleanup(() => {
      view.destroy();
      if (app.topologyView === view) app.topologyView = null;
    });
  });
  return wrap;
}

/* --------------------------------------------------------------- réseau */

export function renderNetwork(app) {
  const stats = app.state.stats || {};
  const peers = (app.state.peers || []).filter((p) => p.state === 'open' || p.state === 'connecting');

  const roomInput = el('input', {
    type: 'text',
    placeholder: 'CODE SALON (A-Z, 0-9)',
    value: app.state.room || '',
    maxLength: 12,
    autocomplete: 'off',
    'aria-label': 'Code du salon'
  });
  const joinBtn = el('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: app.state.room ? 'Rejoindre ce salon' : 'Créer / rejoindre',
    on: {
      click: async () => {
        try {
          const code = await app.mesh.joinRoom(roomInput.value.trim().toUpperCase());
          toast(`Salon ${code} : signalisation en cours`);
          await app.refresh();
        } catch (error) {
          toast(error.message, 'error');
        }
      }
    }
  });
  const inviteBtn = el('button', { class: 'btn', type: 'button', text: 'Poignée de main QR sans serveur', on: { click: () => app.openHandshake() } });

  const modeCards = MODE_IDS.map((id) => {
    const mode = ECO_MODES[id];
    const active = app.state.mode === id;
    return el(
      'button',
      {
        class: `card${active ? ' is-active' : ''}`,
        type: 'button',
        'aria-pressed': active ? 'true' : 'false',
        style: { textAlign: 'left', cursor: 'pointer', borderColor: active ? 'var(--green)' : '' },
        on: {
          click: async () => {
            await app.setMode(id);
            toast(`Mode ${mode.label} activé`);
          }
        }
      },
      [
        el('div', { class: 'card__meta' }, [badge(active ? 'actif' : mode.label, active ? 'ok' : '')]),
        el('h3', { class: 'card__title', text: mode.label }),
        el('p', { class: 'card__desc', text: mode.summary }),
        el('div', { class: 'card__meta' }, [
          el('span', { text: `${mode.maxDegree} voisins max` }),
          el('span', { text: `${mode.maxTransfers} transferts` }),
          el('span', { text: formatBytes(mode.chunkSize) + '/chunk' })
        ])
      ]
    );
  });

  const peerRows = peers.map((peer) =>
    el('tr', {}, [
      el('td', { class: 'mono' }, [shortId(peer.id), peer.label ? el('div', { class: 'card__meta', text: peer.label }) : null]),
      el('td', {}, [badge(peer.state === 'open' ? 'ouvert' : peer.state, peer.state === 'open' ? 'ok' : 'warn')]),
      el('td', { class: 'mono', text: peer.rttMs === null ? '—' : `${peer.rttMs} ms` }),
      el('td', {}, [peer.relayed ? badge('relais', 'relay') : badge('direct', 'ok')]),
      el('td', { class: 'mono', text: `${formatBytes(peer.bytesSent)} / ${formatBytes(peer.bytesReceived)}` }),
      el('td', { class: 'mono', text: formatPercent(peer.score) }),
      el('td', {}, [
        el('div', { class: 'btn-row' }, [
          el('button', {
            class: 'btn btn--sm btn--ghost',
            type: 'button',
            text: 'Panne',
            on: {
              click: async () => {
                await app.mesh.failPeer(peer.id).catch((error) => toast(error.message, 'error'));
                app.refresh();
              }
            }
          }),
          el('button', {
            class: 'btn btn--sm btn--danger',
            type: 'button',
            text: 'Bloquer',
            on: {
              click: async () => {
                await app.mesh.blockPeer(peer.id);
                toast('Pair bloqué');
                app.refresh();
              }
            }
          })
        ])
      ])
    ])
  );

  return el('div', {}, [
    el('div', { class: 'view-head' }, [
      el('div', {}, [
        el('p', { class: 'eyebrow', text: 'maillage adaptatif' }),
        el('h1', { text: 'Réseau' }),
        el('p', {
          text:
            'Le degré de chaque nœud est borné selon le mode. Les voisins sont choisis par latence mesurée, qualité getStats() et disponibilité ; la perte d’un pair déclenche la reconstitution des routes.'
        })
      ]),
      el('div', { class: 'btn-row' }, [inviteBtn])
    ]),
    el('div', { class: 'stats', style: { marginBottom: '16px' } }, [
      stat({ label: 'Pairs directs', value: String(stats.degree ?? 0), note: `limite ${stats.maxDegree ?? '—'}`, tone: stats.degree ? 'good' : '' }),
      stat({ label: 'RTT moyen mesuré', value: stats.avgRtt ? `${Math.round(stats.avgRtt)} ms` : '—', note: 'pings DataChannel' }),
      stat({ label: 'Direct / relais', value: `${stats.direct ?? 0} / ${stats.relayed ?? 0}`, note: 'candidats ICE réels', tone: stats.relayed ? 'warn' : 'good' }),
      stat({ label: 'Signalisation', value: stats.signaling || 'hors ligne', note: app.state.room ? `salon ${app.state.room}` : 'aucun salon', tone: stats.signaling === 'online' ? 'good' : 'warn' })
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [
        el('h2', { text: 'Salon de découverte' }),
        el('span', { class: `chip ${stats.signaling === 'online' ? 'is-online' : 'is-offline'}` }, [el('span', { class: 'chip__dot' }), el('span', { text: stats.signaling || 'hors ligne' })])
      ]),
      el('div', { class: 'grid grid--2' }, [
        el('div', { class: 'field' }, [el('label', { text: 'Code du salon (partagé, non secret)' }), roomInput]),
        el('div', { class: 'field' }, [el('label', { text: 'Actions' }), el('div', { class: 'btn-row' }, [joinBtn])])
      ]),
      el('p', { class: 'section-note', text: 'Le salon ne sert qu’à échanger des SDP. Les archives, elles, ne passent jamais par le serveur.' })
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [el('h2', { text: 'Topologie temps réel' }), el('p', { class: 'panel__hint', text: 'Cliquez un nœud pour inspecter le lien.' })]),
      topologyPanel(app)
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [el('h2', { text: 'Voisins' }), el('span', { class: 'badge', text: `${peers.length} lien(s)` })]),
      peers.length
        ? el('div', { class: 'table-wrap' }, [
            el('table', {}, [
              el('thead', {}, [
                el('tr', {}, ['Pair', 'État', 'RTT', 'Chemin', 'Octets ↑ / ↓', 'Score', 'Actions'].map((h) => el('th', { text: h })))
              ]),
              el('tbody', {}, peerRows)
            ])
          ])
        : empty({ title: 'Aucun voisin', message: 'Rejoignez un salon ou scannez une invitation QR.' })
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [el('h2', { text: 'Mode Green P2P' }), el('span', { class: 'badge badge--ok', text: app.state.mode })]),
      el('div', { class: 'grid grid--3' }, modeCards),
      el('p', { class: 'section-note', text: HONEST_NOTE })
    ])
  ]);
}

/* ------------------------------------------------------------- sécurité */

export function renderSecurity(app) {
  const identity = app.state.identity || {};
  const guard = app.state.stats?.guard || {};
  const admission = app.state.admission || { mode: 'open', requests: [] };
  const blocked = app.state.blocked || [];
  const reports = app.mesh.reports.slice(-10).reverse();
  const securityEvents = (app.state.events || []).filter((e) => /reject|security|corrupt|block|report/i.test(e.kind)).slice(-12).reverse();
  const counters = app.state.stats?.counters || {};

  const labelInput = el('input', { type: 'text', value: identity.label || '', maxLength: 32, 'aria-label': 'Étiquette du pair' });
  const saveLabel = el('button', {
    class: 'btn btn--sm',
    type: 'button',
    text: 'Enregistrer',
    on: {
      click: async () => {
        await app.mesh.setLabel(labelInput.value);
        await app.refresh();
        toast('Étiquette mise à jour');
      }
    }
  });

  const admissionToggle = el('label', { class: 'switch' }, [
    el('input', {
      type: 'checkbox',
      checked: admission.mode === 'approve',
      on: {
        change: async (event) => {
          await app.mesh.setAdmissionMode(event.target.checked ? 'approve' : 'open');
          await app.refresh();
        }
      }
    }),
    el('span', { text: 'Approuver chaque nouveau pair manuellement' })
  ]);

  const requests = (admission.requests || []).map((peer) =>
    el('div', { class: 'test-row' }, [
      el('div', { class: 'test-row__body' }, [
        el('div', { class: 'test-row__title', text: shortId(peer) }),
        el('div', { class: 'test-row__desc', text: 'Demande d’admission en attente' })
      ]),
      el('div', { class: 'btn-row' }, [
        el('button', {
          class: 'btn btn--sm btn--primary',
          type: 'button',
          text: 'Autoriser',
          on: {
            click: async () => {
              await app.mesh.approveAdmission(peer);
              await app.refresh();
              toast('Pair autorisé');
            }
          }
        }),
        el('button', {
          class: 'btn btn--sm btn--danger',
          type: 'button',
          text: 'Refuser',
          on: {
            click: async () => {
              await app.mesh.blockPeer(peer);
              await app.refresh();
            }
          }
        })
      ])
    ])
  );

  return el('div', {}, [
    el('div', { class: 'view-head' }, [
      el('div', {}, [
        el('p', { class: 'eyebrow', text: 'confiance & intégrité' }),
        el('h1', { text: 'Sécurité' }),
        el('p', {
          text:
            'Identité ECDSA P-256 générée localement, manifestes d’archive signés, chunks rejetés si le hachage diverge, listes de blocage et admission contrôlée.'
        })
      ])
    ]),
    el('div', { class: 'grid grid--2' }, [
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Mon identité' }),
        el('div', { class: 'field' }, [el('label', { text: 'Étiquette' }), el('div', { class: 'btn-row' }, [labelInput, saveLabel])]),
        el('div', { class: 'table-wrap' }, [
          el('table', {}, [
            el('tbody', {}, [
              ['Peer ID', identity.id || '—'],
              ['Empreinte clé', identity.fingerprint || '—'],
              ['Algorithme', 'ECDSA P-256 · SHA-256'],
              ['Stockage clé', 'locale (non exportée sauf signature)']
            ].map(([k, v]) => el('tr', {}, [el('th', { scope: 'row', text: k }), el('td', { class: 'mono', text: v })]))
          )
          ])
        ]),
        el('p', { class: 'section-note', text: 'La clé privée ne quitte jamais ce navigateur. Aucun mot de passe n’est demandé.' })
      ]),
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Filtre de messages' }),
        el('div', { class: 'stats' }, [
          stat({ label: 'Acceptés', value: String(guard.accepted ?? 0), tone: 'good' }),
          stat({ label: 'Rejetés', value: String(guard.rejected ?? 0), tone: guard.rejected ? 'warn' : '' }),
          stat({ label: 'Doublons', value: String(guard.duplicates ?? 0) }),
          stat({ label: 'Limite de débit', value: String(guard.rateLimited ?? 0) }),
          stat({ label: 'Signatures invalides', value: String(guard.badSignature ?? 0), tone: guard.badSignature ? 'bad' : '' }),
          stat({ label: 'Chunks rejetés', value: String(app.mesh.transfer.counters.rejectedChunks ?? 0), tone: 'bad' })
        ]),
        el('p', { class: 'panel__hint', style: { marginTop: '10px' } }, [
          `Taille max par message : ${formatBytes(96 * 1024)} · TTL max : 5 sauts · fenêtre anti-rejeu : 5 min · bucket : 60 msg puis 12/s.`
        ])
      ])
    ]),
    el('div', { class: 'grid grid--2' }, [
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Admission dans le salon' }),
        admissionToggle,
        el('div', { style: { marginTop: '10px' } }, requests.length ? requests : [el('p', { class: 'panel__hint', text: 'Aucune demande en attente.' })]),
        el('p', { class: 'section-note', text: 'En mode approbation, un pair non autorisé reçoit un refus et son canal est fermé.' })
      ]),
      el('div', { class: 'panel' }, [
        el('h2', { text: `Pairs bloqués (${blocked.length})` }),
        blocked.length
          ? el('div', { class: 'btn-row' }, blocked.map((peer) =>
              el('button', {
                class: 'btn btn--sm',
                type: 'button',
                text: `Débloquer ${shortId(peer)}`,
                on: {
                  click: async () => {
                    await app.mesh.unblockPeer(peer);
                    await app.refresh();
                  }
                }
              })
            ))
          : el('p', { class: 'panel__hint', text: 'Aucun pair bloqué.' }),
        el('h3', { text: 'Signalements', style: { marginTop: '14px' } }),
        reports.length
          ? el('ul', { class: 'log', style: { margin: 0 } }, reports.map((r) => el('li', { text: `${new Date(r.at).toLocaleTimeString('fr-FR')} · ${shortId(r.about)} · ${r.reason || 'sans motif'}` })))
          : el('p', { class: 'panel__hint', text: 'Aucun signalement local.' })
      ])
    ]),
    el('div', { class: 'panel' }, [
      el('div', { class: 'panel__head' }, [el('h2', { text: 'Journal sécurité' }), el('span', { class: 'badge', text: `${securityEvents.length} événement(s)` })]),
      securityEvents.length
        ? el('div', { class: 'log' }, securityEvents.map((e) =>
            el('span', { class: 'log__line' }, [
              el('span', { class: 'log__time', text: new Date(e.at).toLocaleTimeString('fr-FR') }),
              el('span', { class: 'log__kind', text: e.kind }),
              el('span', { text: JSON.stringify({ ...e, at: undefined, kind: undefined }) })
            ])
          ))
        : el('p', { class: 'panel__hint', text: 'Aucun rejet pour le moment. Lancez le test de corruption dans le P2P LAB.' })
    ]),
    el('div', { class: 'panel' }, [
      el('h2', { text: 'Limites assumées' }),
      el('ul', { style: { margin: 0, paddingLeft: '18px', color: 'var(--muted)', fontSize: '0.86rem' } }, [
        el('li', { text: 'Aucune protection complète contre les attaques Sybil : un attaquant peut créer de nombreuses identités. Les signatures prouvent l’auteur d’un message, pas la rareté des pairs.' }),
        el('li', { text: 'Pas de réseau de confiance transitif : la réputation reste locale (blocage, signalement).' }),
        el('li', { text: 'Les archives sont chiffrées en transit par DTLS (WebRTC) mais stockées en clair dans IndexedDB local.' }),
        el('li', { text: 'Le hash SHA-256 détecte la corruption, il ne remplace pas une preuve de disponibilité.' })
      ])
    ])
  ]);
}

/* ------------------------------------------------------------- P2P LAB */

function testRow(app, test) {
  const result = app.testResults.get(test.id) || { status: 'idle', detail: 'Jamais exécuté' };
  const resultNode = el('div', {
    class: `test-row__result${result.status === 'pass' ? ' is-pass' : result.status === 'fail' ? ' is-fail' : ''}`,
    text: result.detail
  });
  const button = el('button', {
    class: 'btn btn--sm btn--primary',
    type: 'button',
    text: 'Exécuter',
    on: {
      click: async () => {
        button.disabled = true;
        button.textContent = '…';
        resultNode.textContent = 'Exécution…';
        resultNode.className = 'test-row__result';
        try {
          const outcome = await app.runTest(test.id);
          resultNode.textContent = outcome.detail;
          resultNode.className = `test-row__result ${outcome.ok ? 'is-pass' : 'is-fail'}`;
        } catch (error) {
          resultNode.textContent = `Erreur : ${error?.message || error}`;
          resultNode.className = 'test-row__result is-fail';
        } finally {
          button.disabled = false;
          button.textContent = 'Exécuter';
          app.renderTestBadges?.();
        }
      }
    }
  });
  return el('div', { class: 'test-row' }, [
    el('div', { class: 'test-row__body' }, [
      el('div', { class: 'test-row__title', text: test.title }),
      el('div', { class: 'test-row__desc', text: test.desc }),
      resultNode
    ]),
    el('div', { class: 'btn-row' }, [button])
  ]);
}

export const LAB_TESTS = [
  { id: 'datachannel', title: '1 · DataChannel réel', desc: 'Mesure un aller-retour signé sur un canal WebRTC ouvert.' },
  { id: 'signaling-kill', title: '2 · Débrancher la signalisation', desc: 'Coupe le WebSocket et vérifie que les échanges continuent sur les canaux établis.' },
  { id: 'peer-fail', title: '3 · Panne d’un pair', desc: 'Ferme un lien, vérifie la détection et la reconstitution de la réplication.' },
  { id: 'corruption', title: '4 · Rejet d’un chunk corrompu', desc: 'Envoie un chunk dont le contenu ne correspond pas au SHA-256 attendu.' },
  { id: 'resume', title: '5 · Reprise de transfert', desc: 'Supprime un chunk local puis le récupère depuis un pair détenteur.' },
  { id: 'replication', title: '6 · Trois replicas', desc: 'Compte les replicas confirmés par accusés de réception.' },
  { id: 'offline', title: '7 · Persistance hors ligne', desc: 'Écrit et relit un chunk IndexedDB, vérifie le Service Worker et le cache.' },
  { id: 'latency', title: '8 · Latence réelle', desc: 'Sonde tous les pairs et affiche les RTT mesurés.' }
];

export function renderLab(app) {
  const stats = app.state.stats || {};
  const server = app.state.server || { ok: false, latencyMs: null, uptimeSec: 0, peerCount: 0, roomCount: 0 };
  const storage = app.state.storage || {};
  const events = (app.state.events || []).slice(-24).reverse();
  const results = [...app.testResults.values()];
  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;

  const resourceRows = [
    ['Connexions ouvertes', String(stats.degree ?? 0)],
    ['Octets émis (session)', formatBytes(stats.bytesOut || 0)],
    ['Octets reçus (session)', formatBytes(stats.bytesIn || 0)],
    ['Débit instantané ↑', formatRate(stats.rateOut || 0)],
    ['Débit instantané ↓', formatRate(stats.rateIn || 0)],
    ['Chunks servis', String(app.mesh.transfer.counters.servedChunks)],
    ['Chunks récupérés', String(app.mesh.transfer.counters.pulledChunks)],
    ['Stockage utilisé (IDB)', storage.usage ? formatBytes(storage.usage) : '—'],
    ['Quota navigateur', storage.quota ? formatBytes(storage.quota) : '—'],
    ['Mémoire JS (si exposée)', performance.memory ? formatBytes(performance.memory.usedJSHeapSize) : 'non exposée']
  ];

  return el('div', {}, [
    el('div', { class: 'view-head' }, [
      el('div', {}, [
        el('p', { class: 'eyebrow', text: 'laboratoire' }),
        el('h1', { text: 'P2P LAB' }),
        el('p', {
          text:
            'Mesures et tests exécutés en direct dans ce navigateur. Aucune valeur codée en dur : tout provient de getStats(), des pings, des accusés de réception et d’IndexedDB.'
        })
      ]),
      el('div', { class: 'btn-row' }, [
        el('button', {
          class: 'btn btn--ghost',
          type: 'button',
          text: 'Tout exécuter',
          on: {
            click: async (event) => {
              const button = event.currentTarget;
              button.disabled = true;
              for (const test of LAB_TESTS) {
                try {
                  await app.runTest(test.id);
                } catch {
                  /* recorded in results */
                }
              }
              button.disabled = false;
              app.render();
            }
          }
        })
      ])
    ]),
    el('div', { class: 'stats', style: { marginBottom: '16px' } }, [
      stat({ label: 'Pairs', value: String(stats.degree ?? 0), note: `degré max ${stats.maxDegree ?? '—'}`, tone: stats.degree ? 'good' : 'warn' }),
      stat({ label: 'Latence moyenne', value: stats.avgRtt ? `${Math.round(stats.avgRtt)} ms` : '—', note: 'RTT DataChannel' }),
      stat({ label: 'Direct / relais', value: `${stats.direct ?? 0} / ${stats.relayed ?? 0}`, note: 'candidats ICE' }),
      stat({ label: 'Serveur', value: server.ok ? `${server.latencyMs ?? '?'} ms` : 'hors ligne', note: server.ok ? `uptime ${formatDuration((server.uptimeSec || 0) * 1000)}` : 'signalisation coupée', tone: server.ok ? 'good' : 'warn' }),
      stat({ label: 'Tests', value: `${passed}/${LAB_TESTS.length}`, note: `${failed} échec(s)`, tone: failed ? 'warn' : passed ? 'good' : '' })
    ]),
    el('div', { class: 'lab-grid' }, [
      el('div', { class: 'panel' }, [
        el('div', { class: 'panel__head' }, [el('h2', { text: 'Topologie' }), el('span', { class: 'badge', text: 'live' })]),
        topologyPanel(app, { height: 340 }),
        el('div', { class: 'stats', style: { marginTop: '12px' } }, [
          stat({ label: 'Replicas ≥ 3', value: `${(app.state.archives || []).filter((a) => a.health.confirmed >= REPLICA_TARGET).length}/${(app.state.archives || []).length || 0}`, note: 'archives saines' }),
          stat({ label: 'Pairs connus', value: String(new Set([...(app.state.peers || []).map((p) => p.id), ...(app.state.topology?.observed || []).map((o) => o.to)]).size), note: 'directs + observés' })
        ])
      ]),
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Tests interactifs' }),
        el('p', { class: 'panel__hint', text: 'Une mauvaise configuration (aucun pair) produit un échec explicite : les tests ne sont jamais marqués « passés » à vide.' }),
        ...LAB_TESTS.map((test) => testRow(app, test)),
        el('p', { class: 'section-note', text: 'Le test 2 laisse la signalisation coupée : utilisez « Rétablir » dans la bannière pour la redémarrer.' })
      ])
    ]),
    el('div', { class: 'grid grid--2' }, [
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Consommation de ressources' }),
        el('div', { class: 'table-wrap' }, [
          el('table', {}, [
            el('tbody', {}, resourceRows.map(([k, v]) => el('tr', {}, [el('th', { scope: 'row', text: k }), el('td', { class: 'mono', text: v })])))
          ])
        ]),
        el('p', { class: 'section-note', text: 'Mesures de session uniquement. Aucun chiffre d’énergie n’est inventé.' })
      ]),
      el('div', { class: 'panel' }, [
        el('div', { class: 'panel__head' }, [el('h2', { text: 'Journal temps réel' }), el('span', { class: 'badge', text: `${events.length}` })]),
        el('div', { class: 'log' }, events.length
          ? events.map((e) =>
              el('span', { class: 'log__line' }, [
                el('span', { class: 'log__time', text: new Date(e.at).toLocaleTimeString('fr-FR') }),
                el('span', { class: 'log__kind', text: e.kind }),
                el('span', { text: JSON.stringify({ ...e, at: undefined, kind: undefined }) })
              ])
            )
          : el('span', { class: 'log__line', text: 'Aucun événement pour le moment.' }))
      ])
    ]),
    el('div', { class: 'panel' }, [
      el('h2', { text: 'Réplication par archive' }),
      (app.state.archives || []).length
        ? el('div', { class: 'table-wrap' }, [
            el('table', {}, [
              el('thead', {}, [el('tr', {}, ['Archive', 'Chunks locaux', 'Replicas confirmés', 'Détenteurs', 'État'].map((h) => el('th', { text: h })))]),
              el('tbody', {}, (app.state.archives || []).map((view) =>
                el('tr', {}, [
                  el('td', { class: 'mono', text: view.record.title }),
                  el('td', { class: 'mono', text: `${view.localChunks}/${view.record.chunkCount}` }),
                  el('td', { class: 'mono', text: `${view.health.confirmed}/${view.health.target}` }),
                  el('td', { class: 'mono', text: view.health.holders.map((h) => shortId(h)).join(', ') || '—' }),
                  el('td', {}, [badge(view.health.state, view.health.state === 'healthy' ? 'ok' : view.health.state === 'critical' ? 'bad' : 'warn')])
                ])
              ))
            ])
          ])
        : empty({ title: 'Aucune archive', message: 'Publiez une archive pour observer la réplication.' })
    ])
  ]);
}

/* ------------------------------------------------------------- réglages */

/**
 * Hold to Confirm (inspiré de l'œuvre éponyme de guanmo-ai/ui-moments, MIT) :
 * une action destructive ne part pas sur un clic, il faut maintenir le bouton.
 * Clavier : maintenir Espace ou Entrée ; relâcher, quitter ou Échap annule.
 */
function holdToConfirm({ label, hintId, onConfirm, holdMs = 900 }) {
  const button = el(
    'button',
    {
      class: 'btn btn--danger btn--hold',
      type: 'button',
      'aria-describedby': hintId,
      'aria-label': `${label} — maintenir ${(holdMs / 1000).toFixed(1).replace('.', ',')} s pour confirmer`
    },
    [
      el('span', { class: 'btn__fill', 'aria-hidden': 'true' }),
      el('span', { class: 'btn__label', text: label })
    ]
  );
  let timer = null;
  const reset = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    button.classList.remove('is-holding');
  };
  const start = (event) => {
    if (timer) return;
    if (event.type === 'keydown' && (event.repeat || (event.key !== ' ' && event.key !== 'Enter'))) return;
    event.preventDefault();
    button.classList.add('is-holding');
    timer = setTimeout(() => {
      timer = null;
      button.classList.remove('is-holding');
      onConfirm();
    }, holdMs);
  };
  button.addEventListener('pointerdown', start);
  button.addEventListener('keydown', start);
  for (const type of ['pointerup', 'pointerleave', 'pointercancel', 'keyup', 'blur']) {
    button.addEventListener(type, reset);
  }
  button.addEventListener('contextmenu', (event) => event.preventDefault());
  return button;
}

export function renderSettings(app) {
  const identity = app.state.identity || {};
  const storage = app.state.storage || {};
  const ice = app.state.ice || { stun: '', turn: null };
  const profile = app.state.profile || {};

  const label = el('input', { type: 'text', value: identity.label || '', maxLength: 32 });
  const maxMb = el('input', { type: 'number', min: 1, max: 512, value: Math.round(app.mesh.transfer.maxFileBytes / 1048576) });
  const stun = el('input', { type: 'text', placeholder: 'stun:stun.l.google.com:19302', value: ice.stun || '' });
  const turnUrl = el('input', { type: 'text', placeholder: 'turn:turn.example.org:3478', value: ice.turn?.urls || '' });
  const turnUser = el('input', { type: 'text', placeholder: 'utilisateur', value: ice.turn?.username || '' });
  const turnCred = el('input', { type: 'password', placeholder: 'secret', value: ice.turn?.credential || '' });

  const save = el('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: 'Enregistrer les réglages',
    on: {
      click: async () => {
        await app.mesh.setLabel(label.value);
        app.mesh.transfer.maxFileBytes = Math.max(1, Number(maxMb.value) || 48) * 1048576;
        await app.mesh.store.set('maxFileBytes', app.mesh.transfer.maxFileBytes);
        await app.mesh.setIce({
          stun: stun.value.trim(),
          turn: turnUrl.value.trim() ? { urls: turnUrl.value.trim(), username: turnUser.value.trim(), credential: turnCred.value } : null
        });
        await app.refresh();
        toast('Réglages enregistrés');
      }
    }
  });

  // Action destructive : le modal n'efface qu'après un maintien (Hold to Confirm).
  const wipe = el('button', {
    class: 'btn btn--danger',
    type: 'button',
    text: 'Effacer les données locales',
    on: {
      click: () => {
        const hintId = 'wipe-hold-hint';
        const modal = openModal({
          title: 'Effacer toutes les archives locales ?',
          body: el('div', {}, [
            el('p', {
              text: 'Les archives et accusés stockés dans IndexedDB sur cet appareil seront supprimés. Les copies des autres pairs restent intactes.'
            }),
            el('p', {
              id: hintId,
              class: 'section-note',
              text: 'Maintenez le bouton « Effacer » une seconde pour confirmer. Relâcher, quitter le bouton ou Échap annule.'
            })
          ]),
          actions: [
            el('button', { class: 'btn', type: 'button', text: 'Annuler', on: { click: () => modal.close() } }),
            holdToConfirm({
              label: 'Effacer',
              hintId,
              onConfirm: async () => {
                await app.mesh.store.wipe();
                app.mesh.archives.clear();
                app.mesh.ackCache.clear();
                app.mesh.transfer.transfers.clear();
                modal.close();
                await app.refresh();
                toast('Données locales effacées');
              }
            })
          ]
        });
      }
    }
  });

  const install = el('button', {
    class: 'btn',
    type: 'button',
    text: 'Installer l’application',
    on: {
      click: async () => {
        if (app.installEvent) {
          app.installEvent.prompt();
          const choice = await app.installEvent.userChoice.catch(() => null);
          app.installEvent = null;
          toast(choice?.outcome === 'accepted' ? 'Installation lancée' : 'Installation refusée', 'info');
        } else {
          toast('Utilisez le menu du navigateur → « Installer l’application » (HTTPS requis)', 'warn');
        }
      }
    }
  });

  return el('div', {}, [
    el('div', { class: 'view-head' }, [
      el('div', {}, [
        el('p', { class: 'eyebrow', text: 'configuration' }),
        el('h1', { text: 'Réglages' }),
        el('p', { text: 'Ces réglages ne quittent pas l’appareil : ils sont stockés dans IndexedDB.' })
      ])
    ]),
    el('div', { class: 'grid grid--2' }, [
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Identité & fichiers' }),
        el('div', { class: 'field' }, [el('label', { text: 'Étiquette du pair' }), label]),
        el('div', { class: 'field' }, [
          el('label', { text: 'Taille maximale d’un fichier (Mo)' }),
          maxMb,
          el('span', { class: 'field__hint', text: 'Le fichier est chargé en mémoire pour être haché. Au-delà de 64 Mo, les navigateurs mobiles peuvent manquer de mémoire.' })
        ]),
        save
      ]),
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Connectivité ICE' }),
        el('p', { class: 'panel__hint', text: 'Vide = candidats locaux uniquement (fonctionne sur localhost et le même réseau). Un TURN est nécessaire derrière des NAT restrictifs.' }),
        el('div', { class: 'field' }, [el('label', { text: 'STUN' }), stun]),
        el('div', { class: 'grid grid--2' }, [
          el('div', { class: 'field' }, [el('label', { text: 'TURN URL' }), turnUrl]),
          el('div', { class: 'field' }, [el('label', { text: 'TURN utilisateur' }), turnUser])
        ]),
        el('div', { class: 'field' }, [el('label', { text: 'TURN secret' }), turnCred]),
        el('p', { class: 'section-note', text: 'Les connexions relayées sont comptées séparément dans le LAB (candidateType = relay).' })
      ])
    ]),
    el('div', { class: 'grid grid--2' }, [
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Stockage local' }),
        el('div', { class: 'stats' }, [
          stat({ label: 'Mode', value: storage.mode || app.mesh.store.mode }),
          stat({ label: 'Archives', value: String(storage.archives ?? 0) }),
          stat({ label: 'Chunks', value: String(storage.chunks ?? 0) }),
          stat({ label: 'Octets', value: formatBytes(storage.bytes || 0) })
        ]),
        el('p', { class: 'panel__hint', style: { marginTop: '10px' } }, [
          storage.quota ? `Quota navigateur : ${formatBytes(storage.quota)} · utilisé ${formatBytes(storage.usage || 0)}` : 'Quota non exposé par ce navigateur.'
        ]),
        el('div', { class: 'btn-row', style: { marginTop: '12px' } }, [wipe])
      ]),
      el('div', { class: 'panel' }, [
        el('h2', { text: 'Application & mode' }),
        el('p', { class: 'panel__hint' }, [
          `Mode actuel : ${profile.label || app.state.mode} · ${profile.maxDegree} voisins · ${profile.maxTransfers} transferts simultanés · chunk ${formatBytes(profile.chunkSize || 65536)}.`
        ]),
        el('div', { class: 'btn-row' }, [
          el('button', { class: 'btn', type: 'button', text: 'Changer de mode', on: { click: () => app.setMode(MODE_IDS[(MODE_IDS.indexOf(app.state.mode) + 1) % MODE_IDS.length]) } }),
          install
        ]),
        el('p', { class: 'section-note', text: 'Hors-ligne : les archives restent consultables et les transferts en attente repartent à la reconnexion.' })
      ])
    ]),
    el('div', { class: 'panel' }, [
      el('h2', { text: 'Périmètre & limites' }),
      el('ul', { style: { margin: 0, paddingLeft: '18px', color: 'var(--muted)', fontSize: '0.86rem' } }, [
        el('li', { text: 'Le serveur Node ne fait que servir les fichiers et relayer des SDP en mémoire. Il ne peut pas lire les archives.' }),
        el('li', { text: 'WebRTC exige un contexte sécurisé : localhost, ou HTTPS (ou http:// sur une IP LAN uniquement si votre navigateur l’autorise).' }),
        el('li', { text: 'Safari iOS suspend les WebSocket en arrière-plan : l’application se reconnecte au retour au premier plan.' }),
        el('li', { text: 'La clé privée est stockée en localStorage non chiffré, comme toute identité locale de démonstration.' })
      ])
    ])
  ]);
}
