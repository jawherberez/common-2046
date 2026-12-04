/**
 * Accueil « Salon » — calqué sur une messagerie de groupe.
 *
 *  - À gauche : le salon (son code, comment inviter) et les personnes connectées.
 *  - À droite : la conversation. Les messages système (arrivées, départs) sont des
 *    pastilles centrées ; les fichiers partagés sont des bulles, à droite si c’est
 *    vous qui les avez publiés, à gauche sinon.
 *  - En bas : un seul geste, « Partager un fichier » (ou glisser-déposer).
 *
 * Rien n’est inventé : chaque ligne provient d’un événement réel du maillage ou
 * d’un enregistrement d’archive présent dans ce navigateur. Pas de chat libre :
 * hors périmètre du défi.
 */
import { el, toast } from './dom.js';
import { formatBytes, shortId } from '../core/util.js';
import { publishFiles, previewArchive } from './views.js';
import { deviceName } from '../net/mesh.js';

const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const HIDDEN_DOWN_REASONS = new Set(['glare', 'duplicate-identity', 'already-connected', 'degree-pruned']);

const time = (at) => new Date(at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

export function randomRoomCode(length = 6) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
}

export function roomLink(room) {
  const url = new URL(location.href);
  url.hash = `/salon?code=${room}`;
  return url.toString();
}

const initialOf = (text) => (String(text || '?').trim().charAt(0) || '?').toUpperCase();

/** Phrase en français courant pour un événement du maillage, ou null s’il ne concerne pas l’utilisateur. */
export function phraseFor(entry, nameOf) {
  switch (entry.kind) {
    case 'room-joined':
      return `Vous êtes dans le salon ${entry.room}. Les appareils qui saisissent ce code vous rejoignent automatiquement.`;
    case 'peer-joined':
      return entry.newcomer ? `${entry.label || nameOf(entry.peer)} a rejoint le salon` : `Bienvenue : vous êtes connecté avec ${entry.label || nameOf(entry.peer)}`;
    case 'invite-joined':
      if (entry.alreadyOpen) return 'Vous étiez déjà connecté à cette personne.';
      return entry.relayed
        ? `Invitation acceptée : connexion automatique au salon ${entry.room || ''}`.trim()
        : 'Invitation acceptée. Le serveur est injoignable : montrez le code de réponse à l’autre appareil.';
    case 'peer-left-room':
      return `${entry.label || nameOf(entry.peer)} a quitté le salon`;
    case 'peer-down':
    case 'peer-timeout':
      if (HIDDEN_DOWN_REASONS.has(entry.reason)) return null;
      if (!entry.peer || /^(in|inv)-/.test(entry.peer)) return null;
      return `Connexion perdue avec ${nameOf(entry.peer)}. Nouvelle tentative automatique.`;
    case 'signaling-killed':
      return 'Serveur coupé. Les appareils déjà connectés continuent d’échanger directement.';
    case 'archive-corrupt':
      return 'Un fichier reçu a été refusé : son empreinte ne correspond pas à l’original.';
    case 'chunk-rejected':
      return 'Un morceau de fichier abîmé a été refusé.';
    default:
      return null;
  }
}

function nameResolver(app) {
  const peers = new Map((app.state.peers || []).map((peer) => [peer.id, peer.label]));
  const labels = app.mesh.labels || new Map();
  const selfId = app.state.identity?.id;
  return (id) => {
    if (id && id === selfId) return 'Vous';
    return labels.get(id) || peers.get(id) || deviceName(id);
  };
}

/* ------------------------------------------------------------- sidebar */

function onboarding(app) {
  const codeInput = el('input', {
    id: 'salon-code',
    type: 'text',
    inputMode: 'text',
    placeholder: 'Ex. K7M2QX',
    maxLength: 12,
    autocomplete: 'off',
    'aria-label': 'Code du salon'
  });
  const current = app.state.identity?.label;
  const nameInput = el('input', {
    id: 'salon-name',
    type: 'text',
    placeholder: 'Ex. Mariam',
    maxLength: 32,
    autocomplete: 'nickname',
    value: current && current !== 'Anonyme' ? current : ''
  });
  const join = async (code) => {
    try {
      const name = nameInput.value.trim();
      if (name && name !== current) {
        await app.mesh.setLabel(name);
        app.state.identity.label = name;
      }
      await app.mesh.joinRoom(code);
      await app.refresh();
      app.render();
    } catch (error) {
      toast(error.message, 'error');
      codeInput.focus();
    }
  };
  const form = el('form', {
    class: 'start__join',
    on: {
      submit: (event) => {
        event.preventDefault();
        join(codeInput.value.trim().toUpperCase());
      }
    }
  }, [
    el('label', { for: 'salon-code', text: 'Vous avez reçu un code ?' }),
    el('div', { class: 'start__row' }, [codeInput, el('button', { class: 'btn btn--primary', type: 'submit', text: 'Rejoindre' })])
  ]);

  return el('div', { class: 'start' }, [
    el('h2', { class: 'start__title', text: 'Commencez par un salon' }),
    el('p', { class: 'start__text', text: 'Un salon relie vos appareils. Les fichiers passent directement de l’un à l’autre, jamais par le serveur.' }),
    el('div', { class: 'start__name' }, [
      el('label', { for: 'salon-name', text: 'Votre nom (visible par le salon)' }),
      nameInput
    ]),
    el('button', {
      class: 'btn btn--primary btn--block',
      type: 'button',
      text: 'Créer un salon',
      on: { click: () => join(randomRoomCode()) }
    }),
    form,
    el('button', {
      class: 'btn btn--block',
      type: 'button',
      text: 'Scanner un QR d’invitation',
      on: { click: () => app.openInvite('join') }
    })
  ]);
}

function roomCard(app, room) {
  const copyBtn = el('button', {
    class: 'btn btn--sm',
    type: 'button',
    text: 'Copier le lien',
    on: {
      click: async () => {
        try {
          await navigator.clipboard.writeText(roomLink(room));
          copyBtn.textContent = 'Lien copié';
          setTimeout(() => (copyBtn.textContent = 'Copier le lien'), 1600);
        } catch {
          toast(`Lien : ${roomLink(room)}`, 'info', 9000);
        }
      }
    }
  });
  return el('div', { class: 'room-card' }, [
    el('p', { class: 'room-card__label', text: 'Code du salon' }),
    el('p', { class: 'room-card__code', text: room, 'aria-label': `Code du salon : ${room.split('').join(' ')}` }),
    el('p', { class: 'room-card__help', text: 'Donnez ce code, ce lien ou le QR : l’autre appareil entre sans validation de votre part.' }),
    el('div', { class: 'room-card__actions' }, [
      el('button', { class: 'btn btn--sm btn--primary', type: 'button', text: 'Afficher le QR', on: { click: () => app.openInvite('room') } }),
      copyBtn
    ])
  ]);
}

function contactRow({ name, status, online, self = false }) {
  return el('li', { class: `contact${self ? ' contact--self' : ''}` }, [
    el('span', { class: 'contact__avatar', 'aria-hidden': 'true', text: initialOf(name) }),
    el('span', { class: 'contact__body' }, [
      el('span', { class: 'contact__name', text: name }),
      el('span', { class: 'contact__state', text: status })
    ]),
    el('span', { class: `contact__dot${online ? ' is-online' : ''}`, 'aria-hidden': 'true' })
  ]);
}

function sidebar(app, people) {
  const room = app.state.room || '';
  const label = app.state.identity?.label;
  const me = label && label !== 'Anonyme' ? label : deviceName(app.state.identity?.id);
  if (!room) {
    return el('aside', { class: 'salon__side', 'aria-label': 'Démarrer' }, [onboarding(app)]);
  }
  const rows = [contactRow({ name: `${me} (vous)`, status: 'cet appareil', online: true, self: true })];
  for (const peer of people) {
    rows.push(
      contactRow({
        name: peer.label || deviceName(peer.id),
        status: peer.state === 'open' ? 'connecté' : 'connexion en cours…',
        online: peer.state === 'open'
      })
    );
  }
  const otherCode = el('input', { type: 'text', placeholder: 'Autre code', maxLength: 12, autocomplete: 'off', 'aria-label': 'Code d’un autre salon' });
  return el('aside', { class: 'salon__side', 'aria-label': 'Salon et participants' }, [
    roomCard(app, room),
    el('h2', { class: 'salon__section', text: `Dans le salon (${people.length + 1})` }),
    el('ul', { class: 'salon__contacts' }, rows),
    people.length
      ? null
      : el('p', { class: 'salon__hint', text: 'Personne d’autre pour l’instant. Dès qu’un appareil entre le code, il apparaît ici.' }),
    el('details', { class: 'salon__more' }, [
      el('summary', { text: 'Changer de salon' }),
      el('form', {
        class: 'start__row',
        on: {
          submit: async (event) => {
            event.preventDefault();
            try {
              await app.mesh.joinRoom(otherCode.value.trim().toUpperCase());
              await app.refresh();
              app.render();
            } catch (error) {
              toast(error.message, 'error');
            }
          }
        }
      }, [otherCode, el('button', { class: 'btn btn--sm', type: 'submit', text: 'Rejoindre' })]),
      el('button', {
        class: 'btn btn--sm btn--ghost',
        type: 'button',
        text: 'Quitter le salon',
        on: {
          click: async () => {
            app.mesh.leaveRoom();
            await app.mesh.store.set('room', '');
            await app.refresh();
            app.render();
          }
        }
      })
    ])
  ]);
}

/* -------------------------------------------------------------- thread */

function fileKind(mime) {
  if (mime.startsWith('image/')) return 'Image';
  if (mime.startsWith('video/')) return 'Vidéo';
  if (mime.startsWith('audio/')) return 'Son';
  if (mime === 'application/pdf') return 'PDF';
  if (mime.startsWith('text/')) return 'Texte';
  return 'Fichier';
}

function fileStatus(view, mine) {
  const { record, localChunks, localComplete, health } = view;
  if (!localComplete) return `Réception… ${localChunks}/${record.chunkCount} morceaux`;
  const others = Math.max(0, (health?.confirmed || 0) - 1);
  if (mine) return others ? `Reçu par ${others} appareil${others > 1 ? 's' : ''}` : 'En attente d’un autre appareil';
  return 'Reçu et vérifié';
}

function fileBubble(app, view, nameOf) {
  const { record } = view;
  const mine = record.author === app.state.identity?.id;
  const actions = [];
  if (view.localComplete) {
    if (view.previewable) {
      actions.push(el('button', { class: 'btn btn--sm', type: 'button', text: 'Ouvrir', on: { click: () => previewArchive(app, view) } }));
    }
    actions.push(
      el('button', {
        class: 'btn btn--sm',
        type: 'button',
        text: 'Enregistrer',
        on: {
          click: async () => {
            const blob = await app.mesh.transfer.assemble(record.id);
            if (!blob) return toast('Fichier incomplet : la réception continue.', 'warn');
            const url = URL.createObjectURL(blob);
            const a = el('a', { href: url, download: record.title });
            document.body.append(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
          }
        }
      })
    );
  }
  const progress = view.localComplete ? null : el('progress', { class: 'bubble__progress', max: record.chunkCount, value: view.localChunks });
  return el('article', { class: `bubble bubble--file ${mine ? 'bubble--mine' : 'bubble--theirs'}` }, [
    mine ? null : el('p', { class: 'bubble__author', text: nameOf(record.author) }),
    el('div', { class: 'file' }, [
      el('span', { class: 'file__kind', text: fileKind(record.mime) }),
      el('span', { class: 'file__body' }, [
        el('span', { class: 'file__name', text: record.title }),
        el('span', { class: 'file__meta', text: `${formatBytes(record.size)} · ${fileStatus(view, mine)}` })
      ])
    ]),
    progress,
    actions.length ? el('div', { class: 'bubble__actions' }, actions) : null,
    el('span', { class: 'bubble__time', text: time(record.createdAt) })
  ]);
}

function threadItems(app, nameOf) {
  const items = [];
  for (const entry of app.state.events || []) {
    const text = phraseFor(entry, nameOf);
    if (text) items.push({ at: entry.at, node: () => el('p', { class: 'pill', role: 'note' }, [text, el('span', { class: 'pill__time', text: ` ${time(entry.at)}` })]) });
  }
  for (const view of app.state.archives || []) {
    items.push({ at: view.record.createdAt, node: () => fileBubble(app, view, nameOf) });
  }
  return items.sort((a, b) => a.at - b.at).slice(-60);
}

export function renderSalon(app) {
  const room = app.state.room || '';
  const people = (app.state.peers || []).filter(
    (p) => (p.state === 'open' || p.state === 'connecting') && !/^(in|inv)-/.test(p.id || '')
  );
  const online = people.filter((p) => p.state === 'open').length;
  const nameOf = nameResolver(app);
  const transferMax = Math.round(app.mesh.transfer.maxFileBytes / 1048576);

  const fileInput = el('input', {
    type: 'file',
    multiple: true,
    class: 'sr-only',
    tabIndex: -1,
    'aria-hidden': 'true',
    on: { change: () => publishFiles(app, fileInput.files) }
  });

  const stream = el('div', { class: 'salon__stream', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation du salon' });
  const items = threadItems(app, nameOf);
  if (items.length) {
    for (const item of items) stream.append(item.node());
  } else {
    stream.append(
      el('div', { class: 'salon__empty' }, [
        el('p', { class: 'salon__empty-title', text: room ? 'La conversation commence ici' : 'Aucun salon ouvert' }),
        el('p', {
          text: room
            ? 'Partagez un fichier : il est découpé, vérifié puis copié sur les autres appareils du salon.'
            : 'Créez un salon ou entrez un code à gauche. Ensuite, tout se fait tout seul.'
        })
      ])
    );
  }
  requestAnimationFrame(() => {
    stream.scrollTop = stream.scrollHeight;
  });

  const thread = el('section', {
    class: 'salon__thread',
    'aria-label': 'Conversation',
    on: {
      dragover: (event) => {
        if (!room) return;
        event.preventDefault();
        thread.classList.add('is-dragging');
      },
      dragleave: () => thread.classList.remove('is-dragging'),
      drop: (event) => {
        thread.classList.remove('is-dragging');
        if (!room) return;
        event.preventDefault();
        publishFiles(app, event.dataTransfer.files);
      }
    }
  }, [
    el('header', { class: 'salon__head' }, [
      el('span', { class: 'contact__avatar contact__avatar--room', 'aria-hidden': 'true', text: room ? room.charAt(0) : '·' }),
      el('div', { class: 'salon__head-text' }, [
        el('h1', { class: 'salon__title', text: room ? `Salon ${room}` : 'COMMON / 2046' }),
        el('p', {
          class: 'salon__subtitle',
          text: !room
            ? 'Le musée qui vit dans vos navigateurs'
            : online
              ? `Vous et ${online} autre${online > 1 ? 's' : ''} appareil${online > 1 ? 's' : ''} connecté${online > 1 ? 's' : ''}`
              : 'En attente d’un autre appareil…'
        })
      ]),
      room ? el('button', { class: 'btn btn--sm', type: 'button', text: 'Inviter', on: { click: () => app.openInvite('room') } }) : null
    ]),
    stream,
    el('div', { class: 'salon__composer' }, [
      fileInput,
      el('button', {
        class: 'btn btn--primary composer__send',
        type: 'button',
        text: 'Partager un fichier',
        disabled: !room,
        on: { click: () => fileInput.click() }
      }),
      el('p', {
        class: 'salon__composer-hint',
        text: room ? `Ou glissez-le ici. Jusqu’à ${transferMax} Mo. Le serveur ne voit jamais son contenu.` : 'Rejoignez un salon pour partager.'
      })
    ])
  ]);

  return el('div', { class: 'salon' }, [sidebar(app, people), thread]);
}
