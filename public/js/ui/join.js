/**
 * « Inviter » : deux choix, et seulement deux.
 *  - Créer : un salon à 6 chiffres, affiché en grand avec UN seul QR code (un lien).
 *  - Rejoindre : taper les 6 chiffres, ou scanner le QR code avec la caméra arrière.
 *
 * Le QR ne contient qu'un lien « …/#/salon?code=482913 » : il se scanne aussi avec
 * l'appareil photo natif du téléphone, qui ouvre directement le site dans le salon.
 * La connexion qui suit est un DataChannel WebRTC direct (P2P) ; le serveur ou le
 * tracker ne servent qu'à se trouver.
 */
import { el, openModal, toast } from './dom.js';

const CODE_RE = /^\d{6}$/;

export function randomRoomCode() {
  const bytes = crypto.getRandomValues(new Uint32Array(1));
  return String(100000 + (bytes[0] % 900000));
}

export function formatCode(code) {
  const clean = String(code || '');
  return CODE_RE.test(clean) ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean;
}

export function roomLink(room) {
  const url = new URL(location.href);
  url.search = '';
  url.hash = `/salon?code=${room}`;
  return url.toString();
}

/** Lit ce qu'un QR contient : code de salon, ou invitation WebRTC historique. */
export function parseScanned(text) {
  const raw = String(text || '').trim();
  if (CODE_RE.test(raw)) return { kind: 'code', code: raw };
  if (raw.startsWith('C4z.') || raw.startsWith('C4r.')) return { kind: 'offer', encoded: raw };
  try {
    const url = new URL(raw);
    const params = new URLSearchParams((url.hash.split('?')[1] || url.hash.replace(/^#/, '')) || '');
    const code = params.get('code');
    if (code && /^[A-Za-z0-9]{4,12}$/.test(code)) return { kind: 'code', code: code.toUpperCase() };
    const p2p = params.get('p2p');
    if (p2p) return { kind: 'offer', encoded: p2p };
  } catch {
    /* pas une URL */
  }
  return null;
}

async function joinCode(app, code) {
  await app.mesh.joinRoom(code);
  await app.refresh();
  if (location.hash.replace(/^#\/?/, '').split('?')[0] !== 'salon') location.hash = '#/salon';
  else app.render();
}

async function useScanned(app, found) {
  if (found.kind === 'code') return joinCode(app, found.code);
  const result = await app.mesh.acceptInvite(found.encoded, { autoJoin: true });
  if (!result.relayed) toast('Invitation lue, mais l’autre appareil est injoignable. Demandez-lui le code à 6 chiffres.', 'warn', 7000);
  await app.refresh();
  location.hash = '#/salon';
}

/* ---------------------------------------------------------------- code field */

/** Champ 6 chiffres : rejoint tout seul dès le 6e chiffre. */
export function codeField(app, { onJoined, autofocus = false } = {}) {
  const status = el('p', { class: 'code-field__status', role: 'status', 'aria-live': 'polite' });
  const input = el('input', {
    class: 'code-field__input',
    type: 'text',
    inputMode: 'numeric',
    autocomplete: 'one-time-code',
    pattern: '[0-9]*',
    maxLength: 6,
    placeholder: '000000',
    'aria-label': 'Code du salon, 6 chiffres'
  });
  let busy = false;
  const submit = async () => {
    const code = input.value.replace(/\D/g, '');
    if (!CODE_RE.test(code)) {
      status.textContent = 'Le code compte 6 chiffres.';
      return;
    }
    if (busy) return;
    busy = true;
    input.disabled = true;
    status.textContent = `Connexion au salon ${formatCode(code)}…`;
    try {
      await joinCode(app, code);
      onJoined?.(code);
    } catch (error) {
      status.textContent = error?.message || 'Code invalide';
      input.disabled = false;
    } finally {
      busy = false;
    }
  };
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    status.textContent = '';
    if (input.value.length === 6) submit();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submit();
  });
  if (autofocus) setTimeout(() => input.focus(), 60);
  return el('div', { class: 'code-field' }, [input, status]);
}

/* ------------------------------------------------------------------- scanner */

/**
 * Scanner plein écran, caméra arrière. BarcodeDetector quand le navigateur l'a
 * (Chrome Android), sinon jsQR (Safari iOS). La détection s'arrête au premier QR
 * valide : vibration, cadre vert, connexion.
 */
export function openScanner(app, { onDone } = {}) {
  let stream = null;
  let stopped = false;
  let detector = null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const video = el('video', { class: 'scanner-full__video', 'aria-hidden': 'true' });
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');
  video.muted = true;

  const message = el('p', { class: 'scanner-full__message', role: 'status', 'aria-live': 'polite', text: 'Ouverture de la caméra…' });
  const frame = el('div', { class: 'scanner-full__frame', 'aria-hidden': 'true' }, [el('span', { class: 'scanner-full__line' })]);
  const torchBtn = el('button', { class: 'scanner-full__btn', type: 'button', text: 'Lampe', hidden: true });
  const codeBtn = el('button', { class: 'scanner-full__btn', type: 'button', text: 'Saisir le code' });
  const closeBtn = el('button', { class: 'scanner-full__close', type: 'button', 'aria-label': 'Fermer le scanner', text: '×' });

  const overlay = el('div', { class: 'scanner-full', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Scanner le QR code du salon' }, [
    video,
    el('div', { class: 'scanner-full__top' }, [el('p', { class: 'scanner-full__title', text: 'Scanner le QR code' }), closeBtn]),
    frame,
    el('div', { class: 'scanner-full__bottom' }, [message, el('div', { class: 'scanner-full__actions' }, [torchBtn, codeBtn])])
  ]);

  const stop = () => {
    stopped = true;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    document.body.classList.remove('has-scanner');
  };
  const onKey = (event) => {
    if (event.key === 'Escape') stop();
  };
  closeBtn.addEventListener('click', stop);
  codeBtn.addEventListener('click', () => {
    stop();
    openRoomSheet(app, 'join');
  });

  const succeed = async (found) => {
    stopped = true;
    overlay.classList.add('is-found');
    navigator.vibrate?.(70);
    message.textContent = found.kind === 'code' ? `Salon ${formatCode(found.code)} trouvé. Connexion…` : 'Invitation trouvée. Connexion…';
    try {
      await useScanned(app, found);
      setTimeout(stop, 450);
      onDone?.();
    } catch (error) {
      overlay.classList.remove('is-found');
      message.textContent = error?.message || 'Connexion impossible';
      stopped = false;
      requestAnimationFrame(tick);
    }
  };

  let lastInvalid = 0;
  const read = async () => {
    if (detector) {
      const codes = await detector.detect(video);
      return codes?.[0]?.rawValue || null;
    }
    if (typeof globalThis.jsQR !== 'function') return null;
    // Seul le carré central est analysé, réduit : rapide même sur un téléphone modeste.
    const side = Math.min(video.videoWidth, video.videoHeight);
    if (!side) return null;
    const size = Math.min(520, side);
    canvas.width = size;
    canvas.height = size;
    ctx.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
    const image = ctx.getImageData(0, 0, size, size);
    return globalThis.jsQR(image.data, size, size, { inversionAttempts: 'attemptBoth' })?.data || null;
  };

  let lastRun = 0;
  const tick = async (now = 0) => {
    if (stopped) return;
    if (now - lastRun > 110 && video.readyState >= 2) {
      lastRun = now;
      try {
        const text = await read();
        if (text) {
          const found = parseScanned(text);
          if (found) return succeed(found);
          if (Date.now() - lastInvalid > 2500) {
            lastInvalid = Date.now();
            message.textContent = 'Ce QR code n’est pas un salon COMMON / 2046.';
          }
        }
      } catch {
        /* image illisible : on continue */
      }
    }
    requestAnimationFrame(tick);
  };

  const start = async () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      message.textContent = 'La caméra exige une adresse https://. Saisissez le code à 6 chiffres.';
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 1280 } }
      });
    } catch (error) {
      message.textContent =
        error?.name === 'NotAllowedError'
          ? 'Accès à la caméra refusé. Autorisez-le dans les réglages du navigateur, ou saisissez le code.'
          : 'Aucune caméra disponible. Saisissez le code à 6 chiffres.';
      return;
    }
    if (stopped) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    video.srcObject = stream;
    await video.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    if (track?.getCapabilities?.().torch) {
      let on = false;
      torchBtn.hidden = false;
      torchBtn.addEventListener('click', async () => {
        on = !on;
        await track.applyConstraints({ advanced: [{ torch: on }] }).catch(() => {});
        torchBtn.setAttribute('aria-pressed', String(on));
      });
    }
    if ('BarcodeDetector' in globalThis) {
      try {
        const formats = await globalThis.BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
      } catch {
        detector = null;
      }
    }
    message.textContent = 'Placez le QR code dans le cadre.';
    overlay.classList.add('is-live');
    requestAnimationFrame(tick);
  };

  document.body.append(overlay);
  document.body.classList.add('has-scanner');
  document.addEventListener('keydown', onKey);
  closeBtn.focus();
  start();
  return { close: stop };
}

/* -------------------------------------------------------------- invite sheet */

function createView(app, modal) {
  const box = el('div', { class: 'sheet__view' });
  const fill = async (forceNew = false) => {
    box.textContent = '';
    if (forceNew || !app.mesh.room) {
      await app.mesh.joinRoom(randomRoomCode());
      await app.refresh();
      app.render();
    }
    const room = app.mesh.room;
    const link = roomLink(room);
    const canvas = el('canvas', { class: 'sheet__qr', role: 'img', 'aria-label': `QR code du salon ${room}` });
    let drawn = false;
    try {
      drawQr(canvas, link);
      drawn = true;
    } catch {
      drawn = false;
    }
    const copyBtn = el('button', {
      class: 'btn btn--sm',
      type: 'button',
      text: 'Copier le lien',
      on: {
        click: async () => {
          try {
            await navigator.clipboard.writeText(link);
            copyBtn.textContent = 'Lien copié';
          } catch {
            copyBtn.textContent = 'Copie impossible';
          }
          setTimeout(() => (copyBtn.textContent = 'Copier le lien'), 1600);
        }
      }
    });
    box.append(
      el('p', { class: 'sheet__label', text: 'Code du salon' }),
      el('p', { class: 'sheet__code', text: formatCode(room), 'aria-label': `Code : ${room.split('').join(' ')}` }),
      drawn ? canvas : el('p', { class: 'sheet__hint', text: 'QR indisponible sur ce navigateur : le code suffit.' }),
      el('p', {
        class: 'sheet__hint',
        text: 'L’autre appareil tape ce code ou scanne ce QR code. Il entre tout seul, vous êtes prévenu.'
      }),
      el('div', { class: 'sheet__actions' }, [
        copyBtn,
        el('button', { class: 'btn btn--sm btn--ghost', type: 'button', text: 'Nouveau salon', on: { click: () => fill(true) } })
      ])
    );
  };
  fill().catch((error) => box.append(el('p', { class: 'sheet__hint', text: error?.message || String(error) })));
  return box;
}

function joinView(app, modal) {
  return el('div', { class: 'sheet__view' }, [
    el('p', { class: 'sheet__label', text: 'Tapez le code à 6 chiffres' }),
    codeField(app, { autofocus: true, onJoined: () => modal.close() }),
    el('p', { class: 'sheet__or', text: 'ou' }),
    el('button', {
      class: 'btn btn--primary btn--block',
      type: 'button',
      text: 'Scanner le QR code',
      on: {
        click: () => {
          modal.close();
          openScanner(app);
        }
      }
    })
  ]);
}

/** Le bouton « Inviter » : deux choix, Créer ou Rejoindre. */
export function openRoomSheet(app, initial) {
  const body = el('div', { class: 'sheet' });
  const modal = openModal({ title: 'Salon', body });
  const choices = el('div', { class: 'sheet__choices', role: 'tablist', 'aria-label': 'Créer ou rejoindre' });
  const panel = el('div', { class: 'sheet__panel', role: 'tabpanel' });
  const show = (mode) => {
    for (const button of choices.children) button.setAttribute('aria-selected', String(button.dataset.mode === mode));
    panel.textContent = '';
    panel.append(mode === 'create' ? createView(app, modal) : joinView(app, modal));
  };
  for (const [mode, title, text] of [
    ['create', 'Créer', 'Un code et un QR code pour inviter'],
    ['join', 'Rejoindre', 'Avec un code ou un QR code']
  ]) {
    choices.append(
      el('button', { class: 'sheet__choice', type: 'button', role: 'tab', dataset: { mode }, on: { click: () => show(mode) } }, [
        el('span', { class: 'sheet__choice-title', text: title }),
        el('span', { class: 'sheet__choice-text', text })
      ])
    );
  }
  body.append(choices, panel);
  // Déjà dans un salon : on montre son code ; sinon on propose de rejoindre.
  show(initial === 'create' || initial === 'join' ? initial : app.mesh.room ? 'create' : 'join');
  return modal;
}

/* ------------------------------------------------------------------ QR draw */

function drawQr(canvas, text) {
  if (typeof globalThis.qrcode !== 'function') throw new Error('Générateur QR indisponible');
  const qr = globalThis.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 3;
  const cell = Math.max(4, Math.floor(264 / (count + quiet * 2)));
  const size = cell * (count + quiet * 2);
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  canvas.width = size * dpr;
  canvas.height = size * dpr;
  canvas.style.width = `${size}px`;
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, size, size);
  g.fillStyle = '#04100b';
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) g.fillRect((col + quiet) * cell, (row + quiet) * cell, cell, cell);
    }
  }
}
