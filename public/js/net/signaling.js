/**
 * Signaling client. The ONLY thing the backend does: room presence + opaque SDP relay.
 * Includes a hard "kill" switch used by the P2P LAB to prove that established
 * DataChannels survive a dead signaling server.
 */
export class SignalingClient {
  constructor({ room, peerId, onStatus, onMessage, onPeers, url } = {}) {
    this.room = room;
    this.peerId = peerId;
    this.onStatus = onStatus || (() => {});
    this.onMessage = onMessage || (() => {});
    this.onPeers = onPeers || (() => {});
    this.urlOverride = url;
    this.ws = null;
    this.status = 'offline';
    this.killed = false;
    this.attempts = 0;
    this.retryTimer = null;
    this.lastError = null;
    this.connectedAt = null;
    this.messagesIn = 0;
    this.messagesOut = 0;
  }

  endpoint() {
    if (this.urlOverride) return this.urlOverride;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}/ws?room=${encodeURIComponent(this.room)}&peer=${encodeURIComponent(this.peerId)}`;
  }

  setStatus(status, detail = {}) {
    this.status = status;
    this.onStatus(status, { ...detail, attempt: this.attempts, at: Date.now() });
  }

  connect() {
    if (this.killed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.setStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(this.endpoint());
    } catch (error) {
      this.lastError = String(error?.message || error);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempts = 0;
      this.connectedAt = Date.now();
      this.setStatus('online');
      this.send({ t: 'hello' });
    };
    ws.onmessage = (event) => {
      this.messagesIn += 1;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg?.t === 'welcome') {
        this.onPeers(Array.isArray(msg.peers) ? msg.peers : [], { welcome: true });
        return;
      }
      if (msg?.t === 'peer-join' || msg?.t === 'peer-leave') {
        this.onPeers([msg.peer], { type: msg.t });
        return;
      }
      if (msg?.t === 'signal') {
        this.onMessage(msg);
        return;
      }
      if (msg?.t === 'error') {
        this.lastError = msg.code || 'server-error';
      }
    };
    ws.onerror = () => {
      this.lastError = 'websocket-error';
    };
    ws.onclose = () => {
      this.ws = null;
      this.connectedAt = null;
      if (this.killed) {
        this.setStatus('killed');
        return;
      }
      this.setStatus('offline', { reason: this.lastError || 'closed' });
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    if (this.killed) return;
    clearTimeout(this.retryTimer);
    this.attempts += 1;
    const delay = Math.min(15_000, 800 * 2 ** Math.min(this.attempts, 4));
    this.retryTimer = setTimeout(() => this.connect(), delay);
    this.onStatus('retrying', { delay, attempt: this.attempts });
  }

  send(obj) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      this.messagesOut += 1;
      return true;
    } catch {
      return false;
    }
  }

  signal(to, data) {
    return this.send({ t: 'signal', to, data });
  }

  /** LAB: "débranchez le serveur" — drop the socket and refuse to reconnect. */
  kill(reason = 'lab-kill') {
    this.killed = true;
    clearTimeout(this.retryTimer);
    try {
      this.ws?.close(4000, reason);
    } catch {
      /* noop */
    }
    this.ws = null;
    this.setStatus('killed', { reason });
  }

  revive() {
    this.killed = false;
    this.attempts = 0;
    this.lastError = null;
    this.connect();
  }

  close() {
    this.killed = true;
    clearTimeout(this.retryTimer);
    try {
      this.ws?.close(1000, 'bye');
    } catch {
      /* noop */
    }
    this.ws = null;
    this.setStatus('closed');
  }
}
