/** COMMON / 2046 — browser entry point. */
import { loadIdentity } from './core/crypto.js';
import { store } from './net/store.js';
import { MeshManager } from './net/mesh.js';
import { App } from './ui/app.js';
import { DEFAULT_MAX_FILE_BYTES } from './core/chunking.js';
import { toast } from './ui/dom.js';

async function boot() {
  try {
    await store.open();
    const identity = await loadIdentity();
    const mesh = new MeshManager({ identity, store });
    await mesh.init();
    mesh.transfer.maxFileBytes = Number(await store.get('maxFileBytes', DEFAULT_MAX_FILE_BYTES)) || DEFAULT_MAX_FILE_BYTES;

    const app = new App(mesh);
    await app.start();

    const lastRoom = await store.get('room', '');
    if (lastRoom && !mesh.signaling && !mesh.room) {
      // Join quietly so a reload re-enters the previous room.
      await mesh.joinRoom(lastRoom).catch(() => {});
      await app.refresh();
      app.render();
    }

    // Expose for debugging and for the automated e2e harness.
    window.__common2046 = { mesh, app, store };
    if (!window.isSecureContext) {
      toast('Contexte non sécurisé : WebRTC et caméra peuvent être indisponibles. Utilisez localhost ou HTTPS.', 'warn', 9000);
    }
  } catch (error) {
    console.error('[boot]', error);
    const main = document.getElementById('main');
    if (main) {
      main.textContent = '';
      const panel = document.createElement('div');
      panel.className = 'panel';
      const title = document.createElement('h1');
      title.textContent = 'Initialisation impossible';
      const message = document.createElement('p');
      message.textContent = `${error?.message || error}. Web Crypto et IndexedDB exigent un contexte sécurisé (localhost ou HTTPS).`;
      panel.append(title, message);
      main.append(panel);
    }
  }
}

boot();
