/**
 * Invitation modal.
 *  - "Créer" builds a WebRTC offer, compresses it and shows it as QR / link / text.
 *  - "Rejoindre" reads a QR (camera or image), a pasted payload or an invite link,
 *    answers it and shows the answer payload to hand back.
 * All of this works with the signaling server switched off.
 */
import { el, openModal, toast, badge } from './dom.js';
import { parseFragment, joinFragments, readInviteFromHash, decodeInvite } from '../net/invite.js';
import { shortId } from '../core/util.js';
import { randomRoomCode, roomLink } from './join.js';

function drawQr(canvas, text, { modules = 0 } = {}) {
  // Vendor: qrcode-generator (MIT) exposes a global `qrcode` function.
  if (typeof globalThis.qrcode !== 'function') throw new Error('Générateur QR indisponible');
  const qr = globalThis.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 2;
  const size = Math.max(240, modules || 300);
  const cell = Math.floor((size - quiet * 2) / count);
  const pixelSize = cell * count + quiet * 2 * cell;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  canvas.width = pixelSize * dpr;
  canvas.height = pixelSize * dpr;
  canvas.style.width = `${Math.min(360, pixelSize)}px`;
  canvas.style.height = 'auto';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pixelSize, pixelSize);
  ctx.fillStyle = '#04100b';
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) {
        ctx.fillRect((col + quiet) * cell, (row + quiet) * cell, cell, cell);
      }
    }
  }
  return { count, cell };
}

/** Le QR est un confort : sans générateur, la charge utile texte reste le plan A. */
function safeDraw(canvas, text) {
  try {
    drawQr(canvas, text);
    canvas.hidden = false;
    return true;
  } catch {
    canvas.hidden = true;
    return false;
  }
}

/** Feedback de copie sur place (inspiré du « Copy Button » de ui-moments). */
function flashCopied(button) {
  if (button.dataset.timer) clearTimeout(Number(button.dataset.timer));
  const previous = button.dataset.label || button.textContent;
  button.dataset.label = previous;
  button.textContent = 'Copié ✓';
  button.classList.add('is-copied');
  button.setAttribute('aria-live', 'polite');
  button.dataset.timer = String(
    setTimeout(() => {
      button.textContent = previous;
      button.classList.remove('is-copied');
      delete button.dataset.timer;
    }, 1600)
  );
}

function copyable(value, label) {
  const field = el('textarea', {
    class: 'qr-payload',
    readOnly: true,
    spellcheck: false,
    'aria-label': label,
    value
  });
  const button = el('button', {
    class: 'btn btn--sm',
    type: 'button',
    text: 'Copier',
    on: {
      click: async () => {
        try {
          await navigator.clipboard.writeText(value);
          flashCopied(button);
          toast('Copié dans le presse-papier');
        } catch {
          field.select();
          document.execCommand?.('copy');
          flashCopied(button);
          toast('Sélectionné : copiez manuellement', 'warn');
        }
      }
    }
  });
  return { field, button };
}

function tabs(items) {
  const nav = el('div', { class: 'tabs', role: 'tablist' });
  const panels = el('div');
  const buttons = [];
  items.forEach((item, index) => {
    const button = el('button', {
      type: 'button',
      role: 'tab',
      id: `tab-${item.id}`,
      'aria-selected': index === 0 ? 'true' : 'false',
      'aria-controls': `panel-${item.id}`,
      text: item.label
    });
    const panel = el('div', { role: 'tabpanel', id: `panel-${item.id}`, 'aria-labelledby': `tab-${item.id}`, hidden: index !== 0 }, [
      item.content
    ]);
    button.addEventListener('click', () => {
      buttons.forEach((b) => b.setAttribute('aria-selected', 'false'));
      button.setAttribute('aria-selected', 'true');
      [...panels.children].forEach((child) => {
        child.hidden = child.id !== `panel-${item.id}`;
      });
    });
    buttons.push(button);
    nav.append(button);
    panels.append(panel);
  });
  return { nav, panels };
}

async function startCameraScanner(video, onText, statusNode) {
  const cleanups = [];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let stopped = false;
  let detector = null;

  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Caméra indisponible dans ce navigateur');
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
    audio: false
  });
  cleanups.push(() => stream.getTracks().forEach((track) => track.stop()));
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => {});
  cleanups.push(() => {
    stopped = true;
    video.srcObject = null;
  });

  if ('BarcodeDetector' in globalThis) {
    try {
      const formats = await globalThis.BarcodeDetector.getSupportedFormats();
      if (formats.includes('qr_code')) detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
    } catch {
      detector = null;
    }
  }

  const tick = async () => {
    if (stopped) return;
    try {
      if (video.readyState >= 2) {
        if (detector) {
          const codes = await detector.detect(video);
          if (codes?.length) {
            stopped = true;
            onText(codes[0].rawValue);
            return;
          }
        } else if (typeof globalThis.jsQR === 'function') {
          canvas.width = video.videoWidth || 640;
          canvas.height = video.videoHeight || 480;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const result = globalThis.jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
          if (result?.data) {
            stopped = true;
            onText(result.data);
            return;
          }
        }
      }
    } catch (error) {
      if (statusNode) statusNode.textContent = 'Analyse impossible : ' + (error?.message || error);
    }
    if (!stopped) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return () => cleanups.forEach((fn) => fn());
}

export function openHandshakeModal(app, initialTab) {
  const mesh = app.mesh;
  const statusNode = el('p', { class: 'section-note', text: '' });
  const insecure = !window.isSecureContext || ['localhost', '127.0.0.1'].includes(location.hostname);

  const httpsNote = el('p', { class: 'section-note' }, [
    insecure
      ? 'Adresse locale : elle ne fonctionne que sur cet ordinateur. Pour un téléphone, lancez « npm run start:lan » et ouvrez l’adresse réseau affichée.'
      : 'Le scan par caméra est disponible. Coller l’invitation fonctionne aussi.'
  ]);

  /* ------------------------------------------------------------- create side */
  const createCanvas = el('canvas', { class: 'qr-canvas', role: 'img', 'aria-label': 'QR d’invitation' });
  const createPager = el('div', { class: 'qr-pager' });
  const createResult = el('div', { class: 'qr-stage' });
  const createPayloadSlot = el('div', { style: { width: '100%' } });
  const answerInput = el('textarea', {
    class: 'qr-payload',
    placeholder: 'Collez ici la réponse affichée par l’autre appareil…',
    'aria-label': 'Réponse d’invitation'
  });
  const answerBtn = el('button', { class: 'btn btn--primary', type: 'button', text: 'Connecter' });
  let inviteReady = false;
  const answerBox = el('div', { class: 'panel', style: { marginTop: '14px' } }, [
    el('h3', { text: 'Seulement sans serveur : la réponse de l’autre appareil' }),
    el('p', { class: 'panel__hint', text: 'Collez-la ici, la connexion se fait aussitôt.' }),
    answerInput,
    el('div', { class: 'btn-row', style: { marginTop: '8px' } }, [answerBtn])
  ]);

  let fragments = [];
  let page = 0;
  const renderPage = () => {
    if (!fragments.length) return;
    const drawn = safeDraw(createCanvas, fragments[page]);
    createPager.textContent = '';
    if (!drawn) {
      createPager.append(
        el('p', {
          class: 'section-note',
          text: 'QR indisponible dans ce navigateur — la charge utile et le lien ci-dessous suffisent à connecter l’autre appareil.'
        })
      );
      return;
    }
    createPager.append(
      el('button', {
        class: 'btn btn--sm',
        type: 'button',
        text: '◀',
        'aria-label': 'Fragment précédent',
        disabled: fragments.length < 2,
        on: {
          click: () => {
            page = (page - 1 + fragments.length) % fragments.length;
            renderPage();
          }
        }
      }),
      el('span', { text: `QR ${page + 1} / ${fragments.length}` }),
      el('button', {
        class: 'btn btn--sm',
        type: 'button',
        text: '▶',
        'aria-label': 'Fragment suivant',
        disabled: fragments.length < 2,
        on: {
          click: () => {
            page = (page + 1) % fragments.length;
            renderPage();
          }
        }
      })
    );
  };

  const generateBtn = el('button', { class: 'btn btn--primary btn--block', type: 'button', text: 'Générer l’invitation' });

  generateBtn.addEventListener('click', async () => {
    generateBtn.disabled = true;
    generateBtn.textContent = 'Préparation…';
    try {
      const invite = await mesh.createInvite();
      fragments = invite.fragments;
      page = 0;
      renderPage();
      const { field, button } = copyable(invite.encoded, 'Charge utile de l’invitation');
      const linkField = copyable(invite.url, 'Lien d’invitation');
      createPayloadSlot.textContent = '';
      createPayloadSlot.append(
        el('div', { class: 'field' }, [
          el('label', { text: 'Charge utile (copier / coller manuel)' }),
          field,
          el('div', { class: 'btn-row' }, [button])
        ]),
        el('div', { class: 'field' }, [
          el('label', { text: 'Lien d’invitation' }),
          linkField.field,
          el('div', { class: 'btn-row' }, [linkField.button])
        ]),
        el('p', {
          class: 'section-note',
          text: `Salon ${invite.room || '—'} · ${invite.candidates} candidat(s) ICE · ${fragments.length} QR · payload ${invite.encoded.length} caractères`
        })
      );
      statusNode.textContent = 'Invitation prête. Faites-la scanner par l’autre appareil.';
      inviteReady = true;
      toast('Invitation générée — aucun serveur requis');
    } catch (error) {
      toast(`Échec de génération : ${error?.message || error}`, 'error');
      generateBtn.disabled = false;
      generateBtn.textContent = 'Générer l’invitation';
    }
  });

  answerInput.addEventListener('input', () => {
    if (answerInput.value.trim().startsWith('C4z.')) setTimeout(() => answerBtn.click(), 400);
  });
  answerBtn.addEventListener('click', async () => {
    const value = answerInput.value.trim();
    if (!value) {
      toast('Collez la réponse de l’autre appareil', 'warn');
      return;
    }
    answerBtn.disabled = true;
    try {
      const result = await mesh.completeInvite(value);
      toast(`Connexion en cours avec ${shortId(result.peer || 'le pair')}…`);
      statusNode.textContent = 'Connexion WebRTC négociée. Le canal s’ouvre dans un instant.';
      app.refresh();
    } catch (error) {
      toast(`Réponse refusée : ${error?.message || error}`, 'error');
    } finally {
      answerBtn.disabled = false;
    }
  });

  const createPanel = el('div', {}, [
    el('ol', { class: 'qr-steps' }, [
      el('li', { text: 'Générez l’invitation, puis montrez le QR à l’autre appareil.' }),
      el('li', { text: 'Il la scanne : s’il joint le serveur, tout se connecte seul et cette fenêtre se ferme.' }),
      el('li', { text: 'Sans serveur du tout, il affiche une réponse : collez-la ci-dessous.' })
    ]),
    generateBtn,
    el('div', { style: { marginTop: '14px' } }, [createCanvas, createPager, createResult, createPayloadSlot]),
    answerBox
  ]);

  /* --------------------------------------------------------------- join side */
  const joinInput = el('textarea', {
    class: 'qr-payload',
    placeholder: 'Collez une invitation (C4z… / C4r…) ou scannez-la…',
    'aria-label': 'Invitation reçue'
  });
  const video = el('video', { playsInline: true, muted: true, 'aria-label': 'Caméra de scan' });
  const scannerHint = el('div', { class: 'scanner__hint', text: 'Cadrez le QR affiché par l’autre appareil' });
  const scannerBox = el('div', { class: 'scanner', hidden: true }, [video, scannerHint]);
  const scanBtn = el('button', { class: 'btn', type: 'button', text: 'Scanner un QR' });
  const acceptBtn = el('button', { class: 'btn btn--primary', type: 'button', text: 'Rejoindre' });
  const answerOut = el('div', { class: 'qr-stage', hidden: true });
  const answerCanvas = el('canvas', { class: 'qr-canvas', role: 'img', 'aria-label': 'QR de réponse' });
  const answerPager = el('div', { class: 'qr-pager' });
  let stopScan = null;

  const receive = (text) => {
    const fragment = parseFragment(text);
    if (fragment) {
      app.fragmentBuffer = app.fragmentBuffer || new Map();
      app.fragmentBuffer.set(fragment.index, fragment);
      const joined = joinFragments(app.fragmentBuffer);
      if (joined?.complete) {
        app.fragmentBuffer.clear();
        joinInput.value = joined.encoded;
        toast(`QR ${joined.total}/${joined.total} : invitation complète`);
        scheduleAutoAccept(250);
      } else if (joined) {
        toast(`Fragment ${joined.received}/${joined.total} reçu — scannez le suivant`);
      }
      return;
    }
    joinInput.value = text;
    scheduleAutoAccept();
    toast('Invitation lue');
    stopScan?.();
    scannerBox.hidden = true;
  };

  scanBtn.addEventListener('click', async () => {
    if (stopScan) {
      stopScan();
      stopScan = null;
      scannerBox.hidden = true;
      return;
    }
    scannerBox.hidden = false;
    try {
      stopScan = await startCameraScanner(video, receive, scannerHint);
      scannerHint.textContent = 'Cadrez le QR affiché par l’autre appareil';
    } catch (error) {
      scannerBox.hidden = true;
      toast(`Caméra indisponible : ${error?.message || error}`, 'warn');
    }
  });

  let answerFragments = [];
  let answerPage = 0;
  let accepting = false;
  /** Acceptation automatique : un QR complet, un lien ou un collage suffisent. */
  const runAccept = async ({ auto = false } = {}) => {
    const value = joinInput.value.trim();
    if (!value) {
      if (!auto) toast('Collez ou scannez une invitation', 'warn');
      return false;
    }
    if (accepting) return false;
    accepting = true;
    acceptBtn.disabled = true;
    acceptBtn.textContent = auto ? 'Connexion automatique…' : 'Négociation…';
    try {
      const result = await mesh.acceptInvite(value, { autoJoin: true });
      if (result.relayed) {
        statusNode.textContent = result.alreadyOpen
          ? 'Vous étiez déjà connecté à cet appareil.'
          : `Invitation acceptée. Connexion automatique au salon ${result.room || ''}…`;
        app.refresh();
        setTimeout(() => {
          modal.close();
          app.navigate('#/salon');
        }, 1400);
        return true;
      }
      answerFragments = result.fragments;
      safeDraw(answerCanvas, answerFragments[0]);
      const { field, button } = copyable(result.encoded, 'Réponse d’invitation');
      answerPager.textContent = '';
      if (answerFragments.length > 1) {
        answerPager.append(
          el('button', {
            class: 'btn btn--sm',
            type: 'button',
            text: '◀',
            on: {
              click: () => {
                answerPage = (answerPage - 1 + answerFragments.length) % answerFragments.length;
                safeDraw(answerCanvas, answerFragments[answerPage]);
              }
            }
          }),
          el('span', { text: `QR ${answerPage + 1} / ${answerFragments.length}` }),
          el('button', {
            class: 'btn btn--sm',
            type: 'button',
            text: '▶',
            on: {
              click: () => {
                answerPage = (answerPage + 1) % answerFragments.length;
                safeDraw(answerCanvas, answerFragments[answerPage]);
              }
            }
          })
        );
      }
      answerOut.hidden = false;
      answerOut.append(
        el('h3', { text: 'Le serveur est injoignable : faites scanner cette réponse' }),
        answerCanvas,
        answerPager,
        el('div', { class: 'field', style: { width: '100%' } }, [field, el('div', { class: 'btn-row' }, [button])]),
        el('p', { class: 'section-note', text: 'L’autre appareil la colle dans « Réponse de l’autre appareil ».' })
      );
      toast(
        result.relayed
          ? `Salon ${result.room || '—'} rejoint — réponse renvoyée automatiquement`
          : `Salon ${result.room || '—'} rejoint — montrez le QR de réponse`
      );
      statusNode.textContent = result.relayed
        ? 'Connecté automatiquement : aucune réponse à scanner.'
        : 'Montrez le QR ci-dessous à l’autre appareil, ou copiez la réponse.';
      app.refresh();
      return true;
    } catch (error) {
      if (!auto) toast(`Invitation invalide : ${error?.message || error}`, 'error');
      return false;
    } finally {
      accepting = false;
      acceptBtn.disabled = false;
      acceptBtn.textContent = 'Rejoindre';
    }
  };
  acceptBtn.addEventListener('click', () => runAccept());
  let autoTimer = null;
  function scheduleAutoAccept(delay = 800) {
    clearTimeout(autoTimer);
    if (!joinInput.value.trim().startsWith('C4z.')) return;
    autoTimer = setTimeout(() => runAccept({ auto: true }), delay);
  }
  joinInput.addEventListener('input', () => scheduleAutoAccept(900));

  const joinPanel = el('div', {}, [
    el('p', { class: 'panel__hint', text: 'Scannez le QR de l’autre appareil ou collez son invitation : vous entrez automatiquement, sans autre clic.' }),
    joinInput,
    el('div', { class: 'btn-row', style: { margin: '10px 0' } }, [scanBtn, acceptBtn]),
    scannerBox,
    answerOut
  ]);

  /* ------------------------------------------------------------- room side */
  const roomPanel = el('div', {});
  const fillRoomPanel = () => {
    roomPanel.textContent = '';
    const room = mesh.room;
    if (!room) {
      roomPanel.append(
        el('p', { class: 'panel__hint', text: 'Vous n’êtes dans aucun salon. Créez-en un : son code et son QR s’afficheront ici.' }),
        el('button', {
          class: 'btn btn--primary',
          type: 'button',
          text: 'Créer un salon',
          on: {
            click: async () => {
              await mesh.joinRoom(randomRoomCode());
              await app.refresh();
              app.render();
              fillRoomPanel();
            }
          }
        })
      );
      return;
    }
    const link = roomLink(room);
    const canvas = el('canvas', { class: 'qr-canvas', role: 'img', 'aria-label': `QR du salon ${room}` });
    const drawn = safeDraw(canvas, link);
    const linkField = copyable(link, 'Lien du salon');
    roomPanel.append(
      el('p', { class: 'room-card__code', text: room }),
      el('p', {
        class: 'panel__hint',
        text: 'Sur l’autre appareil : scannez ce QR avec l’appareil photo, ou ouvrez le lien, ou tapez le code. Il entre tout seul et tout le monde est prévenu.'
      }),
      drawn ? canvas : el('p', { class: 'section-note', text: 'QR indisponible ici : le code et le lien suffisent.' }),
      el('div', { class: 'field' }, [el('label', { text: 'Lien du salon' }), linkField.field, el('div', { class: 'btn-row' }, [linkField.button])]),
      el('p', {
        class: 'section-note',
        text: 'Ce mode utilise le serveur seulement pour se trouver. Si le serveur est coupé, utilisez l’onglet « Sans serveur ».'
      })
    );
  };
  fillRoomPanel();

  const { nav, panels } = tabs([
    { id: 'room', label: 'Code du salon', content: roomPanel },
    { id: 'join', label: 'J’ai reçu une invitation', content: joinPanel },
    { id: 'create', label: 'Sans serveur', content: createPanel }
  ]);

  const body = el('div', {}, [
    httpsNote,
    nav,
    panels,
    statusNode,
    el('div', { style: { marginTop: '10px' } }, [badge(insecure ? 'contexte local' : 'HTTPS', insecure ? 'warn' : 'ok')])
  ]);

  const modal = openModal({
    title: 'Poignée de main sans serveur',
    body,
    wide: true,
    onClose: () => {
      stopScan?.();
      offEvent?.();
      if (mesh.pending?.size) app.refresh();
    }
  });

  // Onglet de départ : celui demandé, sinon le code du salon.
  document.getElementById(`tab-${initialTab || 'create'}`)?.click();

  // Côté hôte : dès que l’invité est entré, on le dit et on referme la fenêtre.
  const offEvent = mesh.on('event', (entry) => {
    if (!inviteReady) return;
    if (entry.kind === 'invite-completed' || (entry.kind === 'peer-joined' && entry.newcomer)) {
      statusNode.textContent = 'Connecté : le nouvel appareil est dans le salon.';
      inviteReady = false;
      setTimeout(() => modal.close(), 1200);
    }
  });

  // Invite already present in the URL hash (link received from someone else)
  const fromHash = readInviteFromHash();
  if (fromHash?.encoded) {
    joinInput.value = fromHash.encoded;
    const joinTab = document.getElementById('tab-join');
    joinTab?.click();
    scheduleAutoAccept(500);
  }

  const auto = el('button', {
    class: 'btn btn--sm btn--ghost',
    type: 'button',
    text: 'Vérifier l’invitation',
    on: {
      click: async () => {
        try {
          const payload = await decodeInvite(joinInput.value.trim());
          toast(`Invitation pour le salon ${payload.room || '—'} (${payload.label || 'pair'})`);
        } catch (error) {
          toast(`Illisible : ${error.message}`, 'error');
        }
      }
    }
  });
  body.append(el('div', { class: 'btn-row', style: { marginTop: '8px' } }, [auto]));

  return modal;
}
