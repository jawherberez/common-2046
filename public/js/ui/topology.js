/**
 * Live topology canvas. Draws only real state: direct links (green), relayed links
 * (amber), observed neighbours announced by peers (dashed). Hover/click = inspect.
 */
import { hashCode } from '../core/util.js';

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export class TopologyView {
  constructor(canvas, { onSelect } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelect = onSelect || (() => {});
    this.data = { nodes: [], edges: [], observed: [] };
    this.pulses = [];
    this.hover = null;
    this.selected = null;
    this.running = true;
    this.positions = new Map();
    this.raf = null;
    this.startTime = performance.now();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas.parentElement || canvas);
    this.resize();
    this.bindPointer();
    this.loop();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = Math.max(240, rect.width);
    this.height = Math.max(200, rect.height);
    this.canvas.width = Math.round(this.width * dpr);
    this.canvas.height = Math.round(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  bindPointer() {
    const move = (event) => {
      const node = this.hitTest(event);
      this.hover = node;
      this.canvas.style.cursor = node ? 'pointer' : 'default';
    };
    this.canvas.addEventListener('pointermove', move);
    this.canvas.addEventListener('pointerleave', () => {
      this.hover = null;
    });
    this.canvas.addEventListener('click', (event) => {
      const node = this.hitTest(event);
      if (node && !node.self) {
        this.selected = node.id;
        this.onSelect(node.id);
      }
    });
  }

  hitTest(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    for (const [id, pos] of this.positions) {
      if (Math.hypot(pos.x - x, pos.y - y) < pos.r + 6) {
        return { id, self: pos.self, ...pos };
      }
    }
    return null;
  }

  setData(data) {
    this.data = data || { nodes: [], edges: [], observed: [] };
    this.layout();
  }

  layout() {
    const { nodes, edges } = this.data;
    const cx = this.width / 2;
    const cy = this.height / 2;
    const self = nodes.find((n) => n.self);
    this.positions = new Map();
    if (self) this.positions.set(self.id, { x: cx, y: cy, r: 22, self: true, label: self.label });
    const peers = nodes.filter((n) => !n.self);
    const radius = Math.min(this.width, this.height) * 0.34;
    peers.forEach((node, index) => {
      const angle = (index / Math.max(1, peers.length)) * Math.PI * 2 - Math.PI / 2;
      const jitter = ((hashCode(node.id) % 100) / 100 - 0.5) * 26;
      const r = radius + jitter;
      this.positions.set(node.id, {
        x: cx + Math.cos(angle) * r,
        y: cy + Math.sin(angle) * r,
        r: 14,
        self: false,
        label: node.label || node.id,
        open: node.open !== false
      });
    });
    // Observed (2-hop) peers announced by neighbours get an outer ring slot.
    const observedIds = new Set();
    for (const link of this.data.observed || []) {
      if (!this.positions.has(link.to)) observedIds.add(link.to);
    }
    [...observedIds].forEach((id, index) => {
      const angle = (index / Math.max(1, observedIds.size)) * Math.PI * 2 + 0.4;
      const r = radius + 56;
      this.positions.set(id, {
        x: cx + Math.cos(angle) * r,
        y: cy + Math.sin(angle) * r,
        r: 8,
        self: false,
        label: id,
        observed: true
      });
    });
  }

  pulse(peerId) {
    const pos = this.positions.get(peerId);
    const center = [...this.positions.values()].find((p) => p.self);
    if (!pos || !center) return;
    this.pulses.push({ from: center, to: pos, born: performance.now(), inbound: true });
    this.pulses.push({ from: pos, to: center, born: performance.now() + 120, inbound: false });
    if (this.pulses.length > 60) this.pulses.splice(0, this.pulses.length - 60);
  }

  loop = () => {
    if (!this.running) return;
    this.draw();
    this.raf = requestAnimationFrame(this.loop);
  };

  draw() {
    const ctx = this.ctx;
    const now = performance.now();
    const t = (now - this.startTime) / 1000;
    ctx.clearRect(0, 0, this.width, this.height);
    const still = reducedMotion();

    // background rings
    ctx.save();
    ctx.strokeStyle = 'rgba(55,255,161,0.07)';
    for (let i = 1; i <= 3; i += 1) {
      ctx.beginPath();
      ctx.arc(this.width / 2, this.height / 2, 60 * i + (still ? 0 : Math.sin(t * 0.6 + i) * 3), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    const center = [...this.positions.values()].find((p) => p.self);

    // observed links
    ctx.save();
    ctx.setLineDash([4, 5]);
    ctx.strokeStyle = 'rgba(63,107,91,0.55)';
    ctx.lineWidth = 1;
    for (const link of this.data.observed || []) {
      const a = this.positions.get(link.from);
      const b = this.positions.get(link.to);
      if (!a || !b) continue;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.restore();

    // direct edges
    for (const edge of this.data.edges || []) {
      const a = this.positions.get(edge.from);
      const b = this.positions.get(edge.to);
      if (!a || !b) continue;
      const gradient = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      const color = edge.relayed ? '255,209,102' : '55,255,161';
      gradient.addColorStop(0, `rgba(${color},0.75)`);
      gradient.addColorStop(1, `rgba(${color},0.28)`);
      ctx.strokeStyle = gradient;
      ctx.lineWidth = this.hover && (this.hover.id === edge.to || this.hover.id === edge.from) ? 2.6 : 1.6;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // pulses (real traffic events)
    this.pulses = this.pulses.filter((p) => now - p.born < 1100);
    for (const pulse of this.pulses) {
      const progress = Math.max(0, Math.min(1, (now - pulse.born) / 900));
      const x = pulse.from.x + (pulse.to.x - pulse.from.x) * progress;
      const y = pulse.from.y + (pulse.to.y - pulse.from.y) * progress;
      ctx.fillStyle = pulse.inbound ? 'rgba(185,255,217,0.95)' : 'rgba(55,255,161,0.7)';
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // nodes
    for (const [id, pos] of this.positions) {
      const isHover = this.hover && this.hover.id === id;
      const isSelected = this.selected === id;
      const radius = pos.r + (isHover ? 3 : 0);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      if (pos.self) {
        ctx.fillStyle = '#37ffa1';
        ctx.fill();
        ctx.strokeStyle = 'rgba(185,255,217,0.9)';
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (pos.observed) {
        ctx.fillStyle = '#21493a';
        ctx.fill();
        ctx.strokeStyle = 'rgba(63,107,91,0.9)';
        ctx.stroke();
      } else {
        const node = (this.data.edges || []).find((e) => e.to === id);
        ctx.fillStyle = node?.relayed ? '#ffd166' : '#0a2a1c';
        ctx.fill();
        ctx.strokeStyle = node?.relayed ? '#ffd166' : '#37ffa1';
        ctx.lineWidth = isSelected ? 3 : 2;
        ctx.stroke();
      }
      if (!still && !pos.observed) {
        const alpha = 0.12 + Math.sin(t * 1.6 + (hashCode(id) % 10)) * 0.06;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, radius + 7, 0, Math.PI * 2);
        ctx.strokeStyle = pos.self ? `rgba(55,255,161,${alpha + 0.1})` : `rgba(55,255,161,${alpha})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      // labels
      if (!pos.observed || isHover) {
        ctx.font = '10px ui-monospace, monospace';
        ctx.fillStyle = pos.self ? '#04100b' : '#b9ffd9';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(pos.self ? 'MOI' : String(pos.label || id).slice(0, 10), pos.x, pos.y + (pos.self ? 0 : radius + 12));
      }
    }

    if (!this.data.edges?.length) {
      ctx.fillStyle = 'rgba(139,179,161,0.75)';
      ctx.font = '12px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('Aucun pair connecté — créez ou rejoignez un salon', this.width / 2, this.height / 2 + 46);
    }
    if (center) {
      ctx.fillStyle = 'rgba(139,179,161,0.5)';
      ctx.font = '9px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('mesh temps réel', this.width / 2, this.height - 12);
    }
  }

  destroy() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
  }
}
