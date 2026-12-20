import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  where,
  writeBatch,
  serverTimestamp,
  Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { ADMIN_BOOTSTRAP_EMAIL, db, handleFirestoreError, OperationType } from './firebase';

export type TicketStatus = 'DISPONIBLE' | 'RESERVADO' | 'ESPERA' | 'PAGADO';
export type PaymentStatus = 'PENDIENTE' | 'APROBADO' | 'RECHAZADO';
export type ActivePaymentMethodLabel = 'Pago Móvil' | 'Zelle' | 'Efectivo' | 'USDT';
export type PaymentMethodLabel = ActivePaymentMethodLabel | 'Transferencia' | 'Binance';

export interface LiveBcvRateResult {
  rate: number;
  fecha: string;
  isNextDay: boolean;
}

export interface RaffleConfigData {
  brandName: string;
  brandLogo: string;
  tituloRifa: string;
  totalNumeros: number;
  precioTicketUSD: number;
  tasa: number;
  tasaManual: number;
  premios: string;
  noticias: string;
  tickerNoticias: string;
  fechaSorteo: string;
  diasLimitePago: number;
  diasBloqueo: number;
  pmDatos: string;
  zelleDatos: string;
  efectivoDatos: string;
  usdtDatos: string;
  igUrl: string;
  waList: string[];
  adminEmails: string[];
  updatedAtMs?: number;
}

export interface TicketDoc {
  numero: string;
  estatus: TicketStatus;
  displayName: string;
  cedulaHash: string;
  reservedAtMs: number | null;
  paidAtMs: number | null;
  updatedAtMs: number;
}

export interface TicketContactDoc {
  numero: string;
  cedula: string;
  cedulaHash: string;
  nombre: string;
  telefono: string;
  updatedAtMs: number;
}

export interface PaymentReportDoc {
  id: string;
  cedula: string;
  cedulaHash: string;
  nombre: string;
  telefono: string;
  numeros: string[];
  montoUSD: number;
  montoBs: number;
  amountBs: number;
  exchangeRate: number;
  metodo: PaymentMethodLabel;
  referencia: string;
  comprobante: string;
  estatus: PaymentStatus;
  createdAtMs: number;
  resolvedAtMs: number | null;
}

export const DEFAULT_RAFFLE_CONFIG: RaffleConfigData = {
  brandName: 'MEGA RIFAS',
  brandLogo: '',
  tituloRifa: 'Diciembre',
  totalNumeros: 50,
  precioTicketUSD: 5,
  tasa: 919.82,
  tasaManual: 0,
  premios: '(1) Parlante 8"×²',
  noticias: '¡Bienvenidos! Sorteo en vivo este domingo a las 8:00 PM.',
  tickerNoticias:
    '🎉 Próximo sorteo este domingo 8PM | 🏆 Premios espectaculares | 📲 Síguenos en Instagram',
  fechaSorteo: '',
  diasLimitePago: 15,
  diasBloqueo: 3,
  pmDatos: 'Banco: Bancamiga (0172) • Tel: 04129023035 • C.I: 11849041',
  zelleDatos: 'Escribe a soporte para coordinar pago por Zelle.',
  efectivoDatos: 'Escribe a soporte para coordinar pago en efectivo.',
  usdtDatos: 'Escribe a soporte para coordinar pago por USDT.',
  igUrl: 'https://instagram.com/megarifas',
  waList: ['584129023035'],
  adminEmails: [ADMIN_BOOTSTRAP_EMAIL.toLowerCase()],
};

const VALID_ACTIVE_METHODS = new Set<ActivePaymentMethodLabel>([
  'Pago Móvil',
  'Zelle',
  'Efectivo',
  'USDT',
]);

function toMillis(val: unknown): number | null {
  if (!val) return null;
  if (val instanceof Timestamp) return val.toMillis();
  if (typeof val === 'object' && val !== null && 'toMillis' in val) {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof val === 'number' && isFinite(val)) return val;
  return null;
}

function clampStr(v: unknown, maxLen: number): string {
  return String(v === undefined || v === null ? '' : v).trim().slice(0, maxLen);
}

export function normalizeDigits(v: unknown): string {
  return String(v === undefined || v === null ? '' : v).replace(/\D/g, '');
}

export function getTicketPadding(totalNumeros: number): number {
  return totalNumeros >= 1000 ? 3 : 2;
}

export function formatTicketNumber(index: number, totalNumeros: number): string {
  return String(index).padStart(getTicketPadding(totalNumeros), '0');
}

export function isValidTicketNumberForTotal(num: string, totalNumeros: number): boolean {
  const safeTotal = Math.min(1000, Math.max(1, Math.floor(Number(totalNumeros) || 0)));
  if (!safeTotal) return false;
  const trimmed = String(num || '').trim();
  if (!/^[0-9]{2,4}$/.test(trimmed)) return false;
  const idx = parseInt(trimmed, 10);
  if (!isFinite(idx) || idx < 1 || idx > safeTotal) return false;
  return formatTicketNumber(idx, safeTotal) === trimmed;
}

export function compareTicketNumbers(a: string, b: string): number {
  const na = parseInt(a, 10);
  const nb = parseInt(b, 10);
  if (isFinite(na) && isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b);
}

export function normalizeAdminEmail(raw: unknown): string {
  return String(raw === undefined || raw === null ? '' : raw)
    .trim()
    .toLowerCase()
    .slice(0, 120);
}

export function isValidAdminEmailFormat(email: string): boolean {
  return email.length >= 5 && email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function normalizeAdminEmails(rawList: unknown): string[] {
  const primary = ADMIN_BOOTSTRAP_EMAIL.trim().toLowerCase();
  const seen = new Set<string>([primary]);
  const result: string[] = [primary];

  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      const clean = normalizeAdminEmail(item);
      if (!clean || seen.has(clean) || !isValidAdminEmailFormat(clean)) continue;
      seen.add(clean);
      result.push(clean);
      if (result.length >= 20) break;
    }
  }
  return result;
}

export function maskDisplayName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Participante';
  const first = parts[0];
  const short = parts[1] ? `${first} ${parts[1].charAt(0).toUpperCase()}.` : first;
  return short.slice(0, 40);
}

export async function sha256Hex(input: string): Promise<string> {
  const normalized = normalizeDigits(input);
  const data = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = Array.from(new Uint8Array(digest));
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
}

function getTodayVenezuelaIso(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(new Date());
  } catch {
    const ve = new Date(Date.now() - 4 * 3600 * 1000);
    return ve.toISOString().slice(0, 10);
  }
}

function extractIsoDate(raw: unknown): string {
  const s = String(raw || '').trim();
  const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

/**
 * Fetches the newest published BCV rate immediately — including next-day,
 * Friday-for-Monday, or holiday-ahead value dates published before midnight —
 * bypassing browser and CDN caches.
 */
export async function fetchLiveBcvRate(): Promise<LiveBcvRateResult | null> {
  const bust = Date.now();
  const fetchJson = async (url: string): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    try {
      const res = await fetch(url, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const [histRaw, officialRaw] = await Promise.all([
    fetchJson(`https://ve.dolarapi.com/v1/historicos/dolares/oficial?_t=${bust}`),
    fetchJson(`https://ve.dolarapi.com/v1/dolares/oficial?_t=${bust}`),
  ]);

  let bestRate = 0;
  let bestFecha = '';

  const consider = (rateRaw: unknown, fechaRaw: unknown) => {
    const rate = Number(rateRaw);
    if (!isFinite(rate) || rate <= 0) return;
    const fecha = extractIsoDate(fechaRaw);
    if (!bestRate || (fecha && (!bestFecha || fecha > bestFecha))) {
      bestRate = Number(rate.toFixed(2));
      bestFecha = fecha;
    } else if (fecha === bestFecha && bestRate <= 0) {
      bestRate = Number(rate.toFixed(2));
    }
  };

  if (Array.isArray(histRaw)) {
    // Scan the tail (most recent entries) and keep the strictly newest value date
    const recent = histRaw.slice(-30) as Array<{
      fecha?: string;
      promedio?: number;
      venta?: number;
    }>;
    for (const entry of recent) {
      consider(entry?.promedio || entry?.venta, entry?.fecha);
    }
  }

  if (officialRaw && typeof officialRaw === 'object') {
    const o = officialRaw as {
      promedio?: number;
      venta?: number;
      fechaActualizacion?: string;
      fecha?: string;
    };
    consider(o.promedio || o.venta, o.fecha || o.fechaActualizacion);
  }

  if (!bestRate) return null;
  const todayVe = getTodayVenezuelaIso();
  return {
    rate: bestRate,
    fecha: bestFecha || todayVe,
    isNextDay: Boolean(bestFecha && bestFecha > todayVe),
  };
}

export function sanitizeBrandLogoSrc(raw: unknown): string {
  const trimmed = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!trimmed || trimmed.length > 120000) return '';
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed) && trimmed.length <= 2000) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.href;
      }
    } catch {
      return '';
    }
  }
  return '';
}

export async function compressLogoImage(file: File): Promise<string> {
  if (!file.type || !/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type)) {
    throw new Error('Formato de imagen no permitido. Usa PNG, JPG, WEBP o GIF.');
  }
  if (file.size > 6 * 1024 * 1024) {
    throw new Error('La imagen es demasiado pesada (máximo 6 MB).');
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('No se pudo leer el archivo de imagen.'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('El archivo no es una imagen válida.'));
    el.src = dataUrl;
  });

  const maxDim = 240;
  const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
  const w = Math.max(1, Math.round((img.width || maxDim) * scale));
  const h = Math.max(1, Math.round((img.height || maxDim) * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No se pudo procesar la imagen en este navegador.');
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  const candidates = [
    canvas.toDataURL('image/webp', 0.85),
    canvas.toDataURL('image/png'),
    canvas.toDataURL('image/jpeg', 0.82),
  ];
  const valid = candidates.find((c) => c.length <= 110000 && sanitizeBrandLogoSrc(c));
  if (!valid) {
    throw new Error('El logotipo comprimido supera el límite permitido. Prueba una imagen más simple.');
  }
  return valid;
}

export function isSixDigitRef(ref: string): boolean {
  return /^[0-9]{6}$/.test(ref);
}

export function getTicketActivityTimestamp(t: TicketDoc): number {
  if (t.estatus === 'PAGADO') return t.paidAtMs || t.updatedAtMs || t.reservedAtMs || 0;
  if (t.estatus === 'RESERVADO') return t.reservedAtMs || t.updatedAtMs || 0;
  return t.updatedAtMs || t.reservedAtMs || t.paidAtMs || 0;
}

export function getPaymentFrozenBs(p: PaymentReportDoc, fallbackRate = 0): number {
  if (isFinite(p.amountBs) && p.amountBs > 0) return p.amountBs;
  if (isFinite(p.montoBs) && p.montoBs > 0) return p.montoBs;
  if (isFinite(p.montoUSD) && p.montoUSD > 0 && isFinite(fallbackRate) && fallbackRate > 0) {
    return Number((p.montoUSD * fallbackRate).toFixed(2));
  }
  return 0;
}

function parseConfigSnapshot(raw: Record<string, unknown> | undefined): RaffleConfigData {
  if (!raw) return { ...DEFAULT_RAFFLE_CONFIG };
  const total = Math.min(1000, Math.max(1, Math.floor(Number(raw.totalNumeros) || DEFAULT_RAFFLE_CONFIG.totalNumeros)));
  const precio = Number(raw.precioTicketUSD);
  const tasaManual = Number(raw.tasaManual);
  const tasa = Number(raw.tasa);
  const diasPago = Number(raw.diasLimitePago);
  const diasBloq = Number(raw.diasBloqueo);
  const waRaw = Array.isArray(raw.waList) ? raw.waList : DEFAULT_RAFFLE_CONFIG.waList;

  const rawBrand = raw.brandName !== undefined ? clampStr(raw.brandName, 80) : '';
  return {
    brandName: rawBrand || DEFAULT_RAFFLE_CONFIG.brandName,
    brandLogo: sanitizeBrandLogoSrc(raw.brandLogo),
    tituloRifa: raw.tituloRifa !== undefined ? clampStr(raw.tituloRifa, 120) : DEFAULT_RAFFLE_CONFIG.tituloRifa,
    totalNumeros: total,
    precioTicketUSD: isFinite(precio) && precio > 0 ? precio : DEFAULT_RAFFLE_CONFIG.precioTicketUSD,
    tasa: isFinite(tasa) && tasa >= 0 ? tasa : DEFAULT_RAFFLE_CONFIG.tasa,
    tasaManual: isFinite(tasaManual) && tasaManual >= 0 ? tasaManual : 0,
    premios: raw.premios !== undefined ? clampStr(raw.premios, 300) : DEFAULT_RAFFLE_CONFIG.premios,
    noticias: raw.noticias !== undefined ? clampStr(raw.noticias, 500) : DEFAULT_RAFFLE_CONFIG.noticias,
    tickerNoticias: raw.tickerNoticias !== undefined ? clampStr(raw.tickerNoticias, 500) : DEFAULT_RAFFLE_CONFIG.tickerNoticias,
    fechaSorteo: raw.fechaSorteo !== undefined ? clampStr(raw.fechaSorteo, 30) : '',
    diasLimitePago: isFinite(diasPago) && diasPago >= 1 ? Math.floor(diasPago) : 15,
    diasBloqueo: isFinite(diasBloq) && diasBloq >= 0 ? Math.floor(diasBloq) : 3,
    pmDatos: raw.pmDatos !== undefined ? clampStr(raw.pmDatos, 300) : DEFAULT_RAFFLE_CONFIG.pmDatos,
    zelleDatos: raw.zelleDatos !== undefined ? clampStr(raw.zelleDatos, 300) : DEFAULT_RAFFLE_CONFIG.zelleDatos,
    efectivoDatos: raw.efectivoDatos !== undefined ? clampStr(raw.efectivoDatos, 300) : DEFAULT_RAFFLE_CONFIG.efectivoDatos,
    usdtDatos: raw.usdtDatos !== undefined ? clampStr(raw.usdtDatos, 300) : DEFAULT_RAFFLE_CONFIG.usdtDatos,
    igUrl: raw.igUrl !== undefined ? clampStr(raw.igUrl, 200) : DEFAULT_RAFFLE_CONFIG.igUrl,
    waList: waRaw.map((w) => normalizeDigits(w)).filter(Boolean).slice(0, 3),
    adminEmails: normalizeAdminEmails(raw.adminEmails),
    updatedAtMs: toMillis(raw.updatedAt) || undefined,
  };
}

function buildConfigPayload(cfg: RaffleConfigData) {
  return {
    brandName: clampStr(cfg.brandName, 80) || DEFAULT_RAFFLE_CONFIG.brandName,
    brandLogo: sanitizeBrandLogoSrc(cfg.brandLogo),
    tituloRifa: clampStr(cfg.tituloRifa, 120),
    totalNumeros: Math.min(1000, Math.max(1, Math.floor(Number(cfg.totalNumeros) || 50))),
    precioTicketUSD: Number(cfg.precioTicketUSD),
    tasa: Number(cfg.tasa) >= 0 ? Number(cfg.tasa) : 0,
    tasaManual: Number(cfg.tasaManual) >= 0 ? Number(cfg.tasaManual) : 0,
    premios: clampStr(cfg.premios, 300),
    noticias: clampStr(cfg.noticias, 500),
    tickerNoticias: clampStr(cfg.tickerNoticias, 500),
    fechaSorteo: clampStr(cfg.fechaSorteo, 30),
    diasLimitePago: Math.min(365, Math.max(1, Math.floor(Number(cfg.diasLimitePago) || 15))),
    diasBloqueo: Math.min(365, Math.max(0, Math.floor(Number(cfg.diasBloqueo) || 0))),
    pmDatos: clampStr(cfg.pmDatos, 300),
    zelleDatos: clampStr(cfg.zelleDatos, 300),
    efectivoDatos: clampStr(cfg.efectivoDatos, 300),
    usdtDatos: clampStr(cfg.usdtDatos, 300),
    igUrl: clampStr(cfg.igUrl, 200),
    waList: (cfg.waList || []).map((w) => normalizeDigits(w).slice(0, 25)).filter(Boolean).slice(0, 3),
    adminEmails: normalizeAdminEmails(cfg.adminEmails),
    updatedAt: serverTimestamp(),
  };
}

/* ==================== PUBLIC REALTIME SUBSCRIPTIONS ==================== */

export function subscribeRaffleConfig(
  onData: (config: RaffleConfigData, existsInDb: boolean) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = 'raffleConfig/main';
  return onSnapshot(
    doc(db, 'raffleConfig', 'main'),
    (snap) => {
      if (snap.exists()) {
        onData(parseConfigSnapshot(snap.data()), true);
      } else {
        onData({ ...DEFAULT_RAFFLE_CONFIG }, false);
      }
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch (wrapped) {
        if (onError) onError(wrapped as Error);
      }
    }
  );
}

const PUBLIC_TICKET_STATUSES: TicketStatus[] = ['DISPONIBLE', 'RESERVADO', 'ESPERA', 'PAGADO'];
const PAYMENT_REPORT_STATUSES: PaymentStatus[] = ['PENDIENTE', 'APROBADO', 'RECHAZADO'];

function publicTicketsQuery() {
  return query(collection(db, 'tickets'), where('estatus', 'in', PUBLIC_TICKET_STATUSES));
}

function adminPaymentReportsQuery() {
  return query(collection(db, 'paymentReports'), where('estatus', 'in', PAYMENT_REPORT_STATUSES));
}

function adminTicketContactsQuery() {
  return query(collection(db, 'ticketContacts'), where('numero', '>=', '0'));
}

function adminPaymentReferencesQuery() {
  return query(collection(db, 'paymentReferences'), where('estatus', 'in', ['PENDIENTE', 'APROBADO']));
}

export function subscribeTickets(
  onData: (tickets: Record<string, TicketDoc>) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = 'tickets';
  return onSnapshot(
    publicTicketsQuery(),
    (snap) => {
      const map: Record<string, TicketDoc> = {};
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        const numero = String(d.numero || docSnap.id);
        map[numero] = {
          numero,
          estatus: (d.estatus as TicketStatus) || 'DISPONIBLE',
          displayName: String(d.displayName || ''),
          cedulaHash: String(d.cedulaHash || ''),
          reservedAtMs: toMillis(d.reservedAt),
          paidAtMs: toMillis(d.paidAt),
          updatedAtMs: toMillis(d.updatedAt) || Date.now(),
        };
      });
      onData(map);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        if (onError) onError(wrapped as Error);
      }
    }
  );
}

/* ==================== BUYER OPERATIONS ==================== */

export async function reserveTicketsInFirestore(params: {
  cedula: string;
  nombre: string;
  telefono: string;
  numeros: string[];
  totalNumeros?: number;
}): Promise<void> {
  const cedula = normalizeDigits(params.cedula).slice(0, 20);
  const nombre = clampStr(params.nombre, 100);
  const telefono = clampStr(params.telefono, 25);
  if (cedula.length < 4) throw new Error('Ingresa una cédula válida (mínimo 4 dígitos).');
  if (nombre.length < 2) throw new Error('Ingresa tu nombre completo.');
  if (telefono.length < 7) throw new Error('Ingresa un teléfono WhatsApp válido.');
  if (!params.numeros.length || params.numeros.length > 50) {
    throw new Error('Selecciona entre 1 y 50 números.');
  }
  const invalidNum = params.numeros.find((n) =>
    params.totalNumeros !== undefined
      ? !isValidTicketNumberForTotal(n, params.totalNumeros)
      : !/^[0-9]{2,4}$/.test(n) || /^0+$/.test(n)
  );
  if (invalidNum) {
    throw new Error(`El número #${invalidNum} no está dentro del rango válido.`);
  }

  const cedulaHash = await sha256Hex(cedula);
  const displayName = maskDisplayName(nombre);

  // Verify availability on server first to give friendly conflict messages
  const conflicts: string[] = [];
  for (const num of params.numeros) {
    try {
      const existing = await getDoc(doc(db, 'tickets', num));
      if (existing.exists() && existing.data()?.estatus !== 'DISPONIBLE') {
        conflicts.push(num);
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `tickets/${num}`);
    }
  }
  if (conflicts.length) {
    throw new Error(`Estos números ya fueron tomados: #${conflicts.join(', #')}`);
  }

  const batch = writeBatch(db);
  for (const num of params.numeros) {
    batch.set(doc(db, 'tickets', num), {
      numero: num,
      estatus: 'RESERVADO',
      displayName,
      cedulaHash,
      reservedAt: serverTimestamp(),
      paidAt: null,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'ticketContacts', num), {
      numero: num,
      cedula,
      cedulaHash,
      nombre,
      telefono,
      updatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'tickets');
  }
}

export async function submitPaymentReportInFirestore(params: {
  cedula: string;
  nombre: string;
  telefono: string;
  numeros: string[];
  totalNumeros?: number;
  montoUSD: number;
  amountBs: number;
  exchangeRate: number;
  metodo: ActivePaymentMethodLabel;
  referencia: string;
  currentTickets: Record<string, TicketDoc>;
}): Promise<string> {
  const cedula = normalizeDigits(params.cedula).slice(0, 20);
  const nombre = clampStr(params.nombre, 100);
  const telefono = clampStr(params.telefono, 25);
  const referencia = clampStr(params.referencia, 30);
  const requiresBankRef = params.metodo === 'Pago Móvil';

  if (cedula.length < 4) throw new Error('Ingresa una cédula válida.');
  if (nombre.length < 2) throw new Error('Ingresa tu nombre completo.');
  if (telefono.length < 7) throw new Error('Ingresa un teléfono WhatsApp válido.');
  if (!params.numeros.length || params.numeros.length > 50) {
    throw new Error('Selecciona entre 1 y 50 números.');
  }
  const invalidNum = params.numeros.find((n) =>
    params.totalNumeros !== undefined
      ? !isValidTicketNumberForTotal(n, params.totalNumeros)
      : !/^[0-9]{2,4}$/.test(n) || /^0+$/.test(n)
  );
  if (invalidNum) {
    throw new Error(`El número #${invalidNum} no está dentro del rango válido.`);
  }
  if (!VALID_ACTIVE_METHODS.has(params.metodo)) throw new Error('Método de pago inválido.');
  if (!referencia) throw new Error('Ingresa la referencia de pago.');
  if (requiresBankRef && !isSixDigitRef(referencia)) {
    throw new Error('La referencia bancaria debe tener exactamente 6 dígitos numéricos.');
  }

  // 1) Validate unique 6-digit bank reference against active payments in Firestore
  if (requiresBankRef) {
    try {
      const refSnap = await getDoc(doc(db, 'paymentReferences', referencia));
      if (refSnap.exists()) {
        throw new Error(
          'Esta referencia ya fue registrada anteriormente. Verifica los últimos 6 dígitos.'
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('Esta referencia ya fue registrada')) {
        throw error;
      }
      handleFirestoreError(error, OperationType.GET, `paymentReferences/${referencia}`);
    }
  }

  const cedulaHash = await sha256Hex(cedula);
  const displayName = maskDisplayName(nombre);

  // 2) Check each selected ticket on server
  const conflicts: string[] = [];
  const existingSnaps = new Map<string, Record<string, unknown> | null>();
  for (const num of params.numeros) {
    try {
      const snap = await getDoc(doc(db, 'tickets', num));
      if (!snap.exists()) {
        existingSnaps.set(num, null);
      } else {
        const d = snap.data();
        const est = String(d.estatus || 'DISPONIBLE');
        if (est === 'DISPONIBLE' || (est === 'RESERVADO' && d.cedulaHash === cedulaHash)) {
          existingSnaps.set(num, d);
        } else {
          conflicts.push(num);
        }
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `tickets/${num}`);
    }
  }
  if (conflicts.length) {
    throw new Error(
      `Estos números ya no están disponibles o pertenecen a otra cédula: #${conflicts.join(', #')}`
    );
  }

  const reportId = `pay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const batch = writeBatch(db);

  for (const num of params.numeros) {
    const prev = existingSnaps.get(num);
    if (prev && prev.estatus === 'RESERVADO') {
      batch.update(doc(db, 'tickets', num), {
        estatus: 'ESPERA',
        displayName,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(doc(db, 'tickets', num), {
        numero: num,
        estatus: 'ESPERA',
        displayName,
        cedulaHash,
        reservedAt: null,
        paidAt: null,
        updatedAt: serverTimestamp(),
      });
    }

    batch.set(doc(db, 'ticketContacts', num), {
      numero: num,
      cedula,
      cedulaHash,
      nombre,
      telefono,
      updatedAt: serverTimestamp(),
    });
  }

  const frozenBs = isFinite(params.amountBs) && params.amountBs >= 0 ? Number(params.amountBs.toFixed(2)) : 0;
  const appliedRate =
    isFinite(params.exchangeRate) && params.exchangeRate >= 0
      ? Number(params.exchangeRate.toFixed(2))
      : 0;

  batch.set(doc(db, 'paymentReports', reportId), {
    cedula,
    cedulaHash,
    nombre,
    telefono,
    numeros: params.numeros.slice(),
    montoUSD: Number(params.montoUSD.toFixed(2)),
    montoBs: frozenBs,
    amountBs: frozenBs,
    exchangeRate: appliedRate,
    metodo: params.metodo,
    referencia,
    comprobante: '',
    estatus: 'PENDIENTE',
    createdAt: serverTimestamp(),
    resolvedAt: null,
  });

  if (requiresBankRef) {
    batch.set(doc(db, 'paymentReferences', referencia), {
      referencia,
      reportId,
      estatus: 'PENDIENTE',
      createdAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
  } catch (error) {
    // Handle race condition where another user registered the exact same 6 digits simultaneously
    if (requiresBankRef) {
      try {
        const refCheck = await getDoc(doc(db, 'paymentReferences', referencia));
        if (refCheck.exists()) {
          throw new Error(
            'Esta referencia ya fue registrada anteriormente. Verifica los últimos 6 dígitos.'
          );
        }
      } catch (dupErr) {
        if (dupErr instanceof Error && dupErr.message.includes('Esta referencia ya fue registrada')) {
          throw dupErr;
        }
      }
    }
    handleFirestoreError(error, OperationType.WRITE, `paymentReports/${reportId}`);
  }
  return reportId;
}

/* ==================== ADMIN OPERATIONS ==================== */

export async function ensureConfigSeeded(currentConfig: RaffleConfigData): Promise<void> {
  const path = 'raffleConfig/main';
  try {
    const snap = await getDoc(doc(db, 'raffleConfig', 'main'));
    if (!snap.exists()) {
      await setDoc(doc(db, 'raffleConfig', 'main'), buildConfigPayload(currentConfig));
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveRaffleConfigInFirestore(
  config: RaffleConfigData
): Promise<RaffleConfigData> {
  const path = 'raffleConfig/main';
  const payload = buildConfigPayload(config);
  try {
    await setDoc(doc(db, 'raffleConfig', 'main'), payload);
    const verifiedSnap = await getDocFromServer(doc(db, 'raffleConfig', 'main'));
    if (!verifiedSnap.exists()) {
      throw new Error('No se pudo verificar el documento guardado en Firestore.');
    }
    return parseConfigSnapshot(verifiedSnap.data());
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function fetchAdminAllData(): Promise<{
  payments: PaymentReportDoc[];
  contacts: Record<string, TicketContactDoc>;
  tickets: Record<string, TicketDoc>;
}> {
  const [paySnap, contactSnap, ticketSnap] = await Promise.all([
    getDocs(adminPaymentReportsQuery()).catch((e) =>
      handleFirestoreError(e, OperationType.LIST, 'paymentReports')
    ),
    getDocs(adminTicketContactsQuery()).catch((e) =>
      handleFirestoreError(e, OperationType.LIST, 'ticketContacts')
    ),
    getDocs(publicTicketsQuery()).catch((e) =>
      handleFirestoreError(e, OperationType.LIST, 'tickets')
    ),
  ]);

  const payments: PaymentReportDoc[] = [];
  paySnap.forEach((docSnap) => {
    const d = docSnap.data();
    const montoUSD = Number(d.montoUSD) || 0;
    const frozenBs = Number(d.amountBs ?? d.montoBs) || 0;
    const storedRate = Number(d.exchangeRate) || 0;
    const derivedRate =
      storedRate > 0
        ? storedRate
        : montoUSD > 0 && frozenBs > 0
          ? Number((frozenBs / montoUSD).toFixed(2))
          : 0;
    payments.push({
      id: docSnap.id,
      cedula: String(d.cedula || ''),
      cedulaHash: String(d.cedulaHash || ''),
      nombre: String(d.nombre || ''),
      telefono: String(d.telefono || ''),
      numeros: Array.isArray(d.numeros) ? d.numeros.map(String) : [],
      montoUSD,
      montoBs: frozenBs,
      amountBs: frozenBs,
      exchangeRate: derivedRate,
      metodo: (d.metodo as PaymentMethodLabel) || 'Pago Móvil',
      referencia: String(d.referencia || ''),
      comprobante: String(d.comprobante || ''),
      estatus: (d.estatus as PaymentStatus) || 'PENDIENTE',
      createdAtMs: toMillis(d.createdAt) || Date.now(),
      resolvedAtMs: toMillis(d.resolvedAt),
    });
  });
  payments.sort((a, b) => b.createdAtMs - a.createdAtMs);

  const contacts: Record<string, TicketContactDoc> = {};
  contactSnap.forEach((docSnap) => {
    const d = docSnap.data();
    const numero = String(d.numero || docSnap.id);
    contacts[numero] = {
      numero,
      cedula: String(d.cedula || ''),
      cedulaHash: String(d.cedulaHash || ''),
      nombre: String(d.nombre || ''),
      telefono: String(d.telefono || ''),
      updatedAtMs: toMillis(d.updatedAt) || Date.now(),
    };
  });

  const tickets: Record<string, TicketDoc> = {};
  ticketSnap.forEach((docSnap) => {
    const d = docSnap.data();
    const numero = String(d.numero || docSnap.id);
    tickets[numero] = {
      numero,
      estatus: (d.estatus as TicketStatus) || 'DISPONIBLE',
      displayName: String(d.displayName || ''),
      cedulaHash: String(d.cedulaHash || ''),
      reservedAtMs: toMillis(d.reservedAt),
      paidAtMs: toMillis(d.paidAt),
      updatedAtMs: toMillis(d.updatedAt) || Date.now(),
    };
  });

  return { payments, contacts, tickets };
}

export async function resolvePaymentInFirestore(
  report: PaymentReportDoc,
  accion: 'APROBADO' | 'RECHAZADO'
): Promise<void> {
  const batch = writeBatch(db);
  batch.update(doc(db, 'paymentReports', report.id), {
    estatus: accion,
    resolvedAt: serverTimestamp(),
  });

  if (isSixDigitRef(report.referencia)) {
    const refDoc = doc(db, 'paymentReferences', report.referencia);
    try {
      const refSnap = await getDoc(refDoc);
      if (accion === 'APROBADO') {
        if (refSnap.exists()) {
          batch.update(refDoc, { estatus: 'APROBADO' });
        } else {
          batch.set(refDoc, {
            referencia: report.referencia,
            reportId: report.id,
            estatus: 'APROBADO',
            createdAt: serverTimestamp(),
          });
        }
      } else if (refSnap.exists()) {
        batch.delete(refDoc);
      }
    } catch {
      // Non-fatal if reference doc was absent
    }
  }

  const displayName = maskDisplayName(report.nombre);
  for (const num of report.numeros) {
    if (accion === 'APROBADO') {
      batch.set(doc(db, 'tickets', num), {
        numero: num,
        estatus: 'PAGADO',
        displayName,
        cedulaHash: report.cedulaHash,
        reservedAt: null,
        paidAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(doc(db, 'tickets', num), {
        numero: num,
        estatus: 'RESERVADO',
        displayName,
        cedulaHash: report.cedulaHash,
        reservedAt: serverTimestamp(),
        paidAt: null,
        updatedAt: serverTimestamp(),
      });
    }
    batch.set(doc(db, 'ticketContacts', num), {
      numero: num,
      cedula: report.cedula,
      cedulaHash: report.cedulaHash,
      nombre: report.nombre,
      telefono: report.telefono,
      updatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `paymentReports/${report.id}`);
  }
}

export async function releaseSingleTicketInFirestore(numero: string): Promise<void> {
  const batch = writeBatch(db);
  batch.delete(doc(db, 'tickets', numero));
  batch.delete(doc(db, 'ticketContacts', numero));
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `tickets/${numero}`);
  }
}

export async function editTicketInFirestore(params: {
  numero: string;
  estatus: TicketStatus;
  cedula: string;
  nombre: string;
  telefono: string;
}): Promise<void> {
  if (params.estatus === 'DISPONIBLE') {
    await releaseSingleTicketInFirestore(params.numero);
    return;
  }

  const rawCed = normalizeDigits(params.cedula).slice(0, 20);
  const rawNom = clampStr(params.nombre, 100);
  const rawTel = clampStr(params.telefono, 25);
  const cedula = rawCed.length >= 4 ? rawCed : '0000';
  const nombre = rawNom.length >= 2 ? rawNom : 'Participante';
  const telefono = rawTel.length >= 7 ? rawTel : '0000000';
  const cedulaHash = await sha256Hex(cedula);

  const batch = writeBatch(db);
  batch.set(doc(db, 'tickets', params.numero), {
    numero: params.numero,
    estatus: params.estatus,
    displayName: maskDisplayName(nombre),
    cedulaHash,
    reservedAt: params.estatus === 'RESERVADO' ? serverTimestamp() : null,
    paidAt: params.estatus === 'PAGADO' ? serverTimestamp() : null,
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'ticketContacts', params.numero), {
    numero: params.numero,
    cedula,
    cedulaHash,
    nombre,
    telefono,
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `tickets/${params.numero}`);
  }
}

export async function resetRaffleInFirestore(): Promise<void> {
  const [tSnap, cSnap, pSnap, rSnap] = await Promise.all([
    getDocs(publicTicketsQuery()).catch((e) =>
      handleFirestoreError(e, OperationType.LIST, 'tickets')
    ),
    getDocs(adminTicketContactsQuery()).catch((e) =>
      handleFirestoreError(e, OperationType.LIST, 'ticketContacts')
    ),
    getDocs(adminPaymentReportsQuery()).catch((e) =>
      handleFirestoreError(e, OperationType.LIST, 'paymentReports')
    ),
    getDocs(adminPaymentReferencesQuery()).catch((e) =>
      handleFirestoreError(e, OperationType.LIST, 'paymentReferences')
    ),
  ]);

  const refs = [
    ...tSnap.docs.map((d) => d.ref),
    ...cSnap.docs.map((d) => d.ref),
    ...pSnap.docs.map((d) => d.ref),
    ...rSnap.docs.map((d) => d.ref),
  ];

  try {
    for (let i = 0; i < refs.length; i += 400) {
      const batch = writeBatch(db);
      for (const ref of refs.slice(i, i + 400)) {
        batch.delete(ref);
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, 'tickets');
  }
}
