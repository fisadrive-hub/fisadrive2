import 'dotenv/config';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const ADMIN_EMAILS = new Set(['fisadrive@gmail.com', 'qaqilsaeed@gmail.com']);
const DEFAULT_BUSINESS_EMAIL = 'fisadrive@gmail.com';
const DEFAULT_BUSINESS_WHATSAPP = '447429494921';
const TRAVEL_BUFFER_MINUTES = 30;

const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
  projectId?: string;
  firestoreDatabaseId?: string;
};

if (!firebaseConfig.projectId || firebaseConfig.projectId === 'remixed-project-id') {
  throw new Error('Firebase projectId is missing or unconfigured in firebase-applet-config.json');
}

const FIREBASE_PROJECT_ID = firebaseConfig.projectId;
const FIREBASE_DATABASE_ID = firebaseConfig.firestoreDatabaseId || '(default)';
const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

interface FirebaseJwtHeader {
  alg?: string;
  kid?: string;
}

interface FirebaseJwtPayload {
  aud?: string;
  iss?: string;
  sub?: string;
  exp?: number;
  iat?: number;
  auth_time?: number;
  email?: string;
  email_verified?: boolean;
}

let cachedCerts: Record<string, string> = {};
let certsExpiresAt = 0;

async function getFirebasePublicCerts(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && certsExpiresAt > now && Object.keys(cachedCerts).length > 0) {
    return cachedCerts;
  }

  const res = await fetch(GOOGLE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public certificates (${res.status})`);
  }

  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;

  cachedCerts = (await res.json()) as Record<string, string>;
  certsExpiresAt = now + maxAgeSec * 1000;
  return cachedCerts;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const json = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(json) as T;
}

async function verifyFirebaseIdToken(idToken: string): Promise<FirebaseJwtPayload> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT.');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson<FirebaseJwtHeader>(headerB64);
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported JWT algorithm or missing key ID.');
  }

  let certs = await getFirebasePublicCerts(false);
  let certPem = certs[header.kid];
  if (!certPem) {
    certs = await getFirebasePublicCerts(true);
    certPem = certs[header.kid];
  }
  if (!certPem) {
    throw new Error('Unknown Firebase signing key.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const isValidSignature = verifier.verify(certPem, Buffer.from(signatureB64, 'base64url'));
  if (!isValidSignature) {
    throw new Error('Invalid Firebase token signature.');
  }

  const payload = decodeBase64UrlJson<FirebaseJwtPayload>(payloadB64);
  const nowSec = Math.floor(Date.now() / 1000);

  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Expired token.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Token issued in the future.');
  }
  if (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 300) {
    throw new Error('Invalid auth_time.');
  }
  if (payload.aud !== FIREBASE_PROJECT_ID) {
    throw new Error('Invalid token audience.');
  }
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
    throw new Error('Invalid token issuer.');
  }
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) {
    throw new Error('Invalid token subject.');
  }

  return payload;
}

const UPLOADS_ROOT = path.resolve(process.cwd(), 'uploads');
const STORIES_DIR = path.join(UPLOADS_ROOT, 'stories');
fs.mkdirSync(STORIES_DIR, { recursive: true });

function detectImageExtension(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'png';
  }
  // WEBP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

async function verifyBearerToken(
  req: express.Request,
  res: express.Response
): Promise<{ idToken: string; payload: FirebaseJwtPayload } | null> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return null;
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    res.status(401).json({ error: 'Missing authentication token.' });
    return null;
  }

  try {
    const payload = await verifyFirebaseIdToken(idToken);
    return { idToken, payload };
  } catch {
    res.status(401).json({ error: 'Invalid or expired session token.' });
    return null;
  }
}

async function verifyAdminRequest(
  req: express.Request,
  res: express.Response
): Promise<boolean> {
  const verified = await verifyBearerToken(req, res);
  if (!verified) return false;

  const email = (verified.payload.email || '').toLowerCase();
  if (!verified.payload.email_verified || !ADMIN_EMAILS.has(email)) {
    res.status(403).json({ error: 'Instructor permissions required.' });
    return false;
  }
  return true;
}

type FirestoreFieldValue = {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
};

interface AuthoritativeBooking {
  id: string;
  userId: string;
  reference: string;
  name: string;
  email: string;
  phone: string;
  address1: string;
  city: string;
  postcode: string;
  service: string;
  date: string;
  time: string;
  endTime: string;
  durationHours: number;
  status: string;
  notes?: string;
  transmissionPreference?: string;
  experienceLevel?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function addMinutesToTime(time: string, deltaMinutes: number): string {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return time;
  const total = (((Number(match[1]) * 60 + Number(match[2]) + deltaMinutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(total / 60)).padStart(2, '0');
  const mm = String(total % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatDateReadableServer(isoDate: string): string {
  const parsed = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function formatExperienceLabel(level?: string): string {
  if (level === 'some') return 'Some Previous Lessons';
  if (level === 'test-ready') return 'Near Test Ready';
  if (level === 'complete') return 'Complete Beginner';
  return '';
}

function strField(fields: Record<string, FirestoreFieldValue> | undefined, key: string): string {
  const val = fields?.[key]?.stringValue;
  return typeof val === 'string' ? val.trim() : '';
}

function numField(fields: Record<string, FirestoreFieldValue> | undefined, key: string, fallback: number): number {
  const field = fields?.[key];
  if (field?.integerValue !== undefined) {
    const n = Number(field.integerValue);
    return Number.isFinite(n) ? n : fallback;
  }
  if (typeof field?.doubleValue === 'number' && Number.isFinite(field.doubleValue)) {
    return field.doubleValue;
  }
  return fallback;
}

async function fetchBookingFromFirestore(
  bookingId: string,
  idToken: string
): Promise<AuthoritativeBooking | null> {
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    FIREBASE_PROJECT_ID
  )}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents`;

  const res = await fetch(`${baseUrl}/bookings/${encodeURIComponent(bookingId)}`, {
    headers: { Authorization: `Bearer ${idToken}` },
  });

  if (res.status === 404 || res.status === 403) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`Firestore booking lookup failed (${res.status})`);
  }

  const docJson = (await res.json()) as { fields?: Record<string, FirestoreFieldValue> };
  const fields = docJson.fields;
  if (!fields) return null;

  const userId = strField(fields, 'userId');
  const time = strField(fields, 'time');
  const durationHours = Math.max(1, Math.min(3, Math.round(numField(fields, 'durationHours', 1))));
  const endTime = strField(fields, 'endTime') || addMinutesToTime(time, durationHours * 60);

  let transmissionPreference = '';
  let experienceLevel = '';
  if (userId && /^[a-zA-Z0-9_-]{1,128}$/.test(userId)) {
    try {
      const profileRes = await fetch(
        `${baseUrl}/users/${encodeURIComponent(userId)}/private/applicant`,
        { headers: { Authorization: `Bearer ${idToken}` } }
      );
      if (profileRes.ok) {
        const profileJson = (await profileRes.json()) as {
          fields?: Record<string, FirestoreFieldValue>;
        };
        transmissionPreference = strField(profileJson.fields, 'transmissionPreference');
        experienceLevel = strField(profileJson.fields, 'experienceLevel');
      }
    } catch {
      // Applicant profile enrichment is optional
    }
  }

  return {
    id: bookingId,
    userId,
    reference: strField(fields, 'reference'),
    name: strField(fields, 'name'),
    email: strField(fields, 'email'),
    phone: strField(fields, 'phone'),
    address1: strField(fields, 'address1'),
    city: strField(fields, 'city'),
    postcode: strField(fields, 'postcode'),
    service: strField(fields, 'service'),
    date: strField(fields, 'date'),
    time,
    endTime,
    durationHours,
    status: strField(fields, 'status') || 'pending',
    notes: strField(fields, 'notes') || undefined,
    transmissionPreference: transmissionPreference || undefined,
    experienceLevel: experienceLevel || undefined,
  };
}

function buildNotificationMessage(
  booking: AuthoritativeBooking,
  event: 'created' | 'confirmed' | 'cancelled'
): { subject: string; text: string; html: string } {
  const headline =
    event === 'confirmed'
      ? 'Booking Confirmed'
      : event === 'cancelled'
        ? 'Booking Cancelled'
        : 'New Booking Request';
  const unit = booking.durationHours === 1 ? 'hr' : 'hrs';
  const timeRange = `${booking.time} – ${booking.endTime} (${booking.durationHours} ${unit})`;
  const bufferEnd = addMinutesToTime(booking.endTime, TRAVEL_BUFFER_MINUTES);
  const bufferRange = `${booking.endTime} – ${bufferEnd} (${TRAVEL_BUFFER_MINUTES} min)`;
  const readableDate = formatDateReadableServer(booking.date);
  const fullAddress = [booking.address1, booking.city, booking.postcode].filter(Boolean).join(', ');
  const expLabel = formatExperienceLabel(booking.experienceLevel);

  const lines = [
    `FisaDrive — ${headline}`,
    `Reference: ${booking.reference}`,
    `Status: ${booking.status.toUpperCase()}`,
    '',
    `Course: ${booking.service}`,
    `Date: ${readableDate}`,
    `Lesson Time: ${timeRange}`,
    `Travel Buffer: ${bufferRange}`,
    '',
    `Learner Name: ${booking.name}`,
    `Phone: ${booking.phone}`,
    `Email: ${booking.email}`,
    `Pick-Up Address: ${fullAddress}`,
  ];

  if (booking.transmissionPreference) {
    lines.push(`Transmission: ${booking.transmissionPreference}`);
  }
  if (expLabel) {
    lines.push(`Experience: ${expLabel}`);
  }
  if (booking.notes) {
    lines.push(`Notes: ${booking.notes}`);
  }

  const rows: Array<[string, string]> = [
    ['Reference', booking.reference],
    ['Status', booking.status.toUpperCase()],
    ['Course', booking.service],
    ['Date', readableDate],
    ['Lesson Time', timeRange],
    ['Travel Buffer', bufferRange],
    ['Learner Name', booking.name],
    ['Phone', booking.phone],
    ['Email', booking.email],
    ['Pick-Up Address', fullAddress],
  ];
  if (booking.transmissionPreference) rows.push(['Transmission', booking.transmissionPreference]);
  if (expLabel) rows.push(['Experience', expLabel]);
  if (booking.notes) rows.push(['Notes', booking.notes]);

  const tableRowsHtml = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e4e9;color:#5b606a;font-size:13px;width:140px;">${escapeHtml(
          label
        )}</td><td style="padding:8px 12px;border-bottom:1px solid #e2e4e9;color:#16161d;font-size:13px;font-weight:600;">${escapeHtml(
          value
        )}</td></tr>`
    )
    .join('');

  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;background:#fafafa;padding:24px;color:#16161d;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e4e9;border-radius:4px;overflow:hidden;">
      <div style="background:#16161d;color:#ffffff;padding:18px 20px;">
        <div style="font-size:12px;color:#f7b91a;font-weight:bold;letter-spacing:0.06em;text-transform:uppercase;">FisaDrive</div>
        <h2 style="margin:4px 0 0;font-size:20px;">${escapeHtml(headline)}</h2>
      </div>
      <table style="width:100%;border-collapse:collapse;">${tableRowsHtml}</table>
    </div>
  </body></html>`;

  const subject = `[FisaDrive] ${headline}: ${booking.reference} — ${booking.name} (${readableDate}, ${booking.time})`;
  return { subject, text: lines.join('\n'), html };
}

type ChannelResult = 'sent' | 'not_configured' | 'failed';

async function sendBusinessWhatsAppAlert(text: string): Promise<ChannelResult> {
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const toRaw = (process.env.BUSINESS_WHATSAPP_NUMBER || DEFAULT_BUSINESS_WHATSAPP).trim();
  const toDigits = toRaw.replace(/\D/g, '');

  if (!accessToken || !phoneNumberId) {
    return 'not_configured';
  }
  if (!/^[0-9]{6,25}$/.test(phoneNumberId) || !/^[0-9]{10,15}$/.test(toDigits)) {
    console.error('Invalid WhatsApp Cloud API phone configuration.');
    return 'failed';
  }

  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toDigits,
          type: 'text',
          text: { body: text.slice(0, 4000) },
        }),
      }
    );
    if (!res.ok) {
      console.error(`WhatsApp Cloud API returned HTTP ${res.status}`);
      return 'failed';
    }
    return 'sent';
  } catch (err) {
    console.error('WhatsApp notification request failed:', err instanceof Error ? err.message : err);
    return 'failed';
  }
}

function buildLearnerEmailMessage(
  booking: AuthoritativeBooking,
  event: 'created' | 'confirmed' | 'cancelled'
): { subject: string; text: string; html: string } {
  const headline =
    event === 'confirmed'
      ? 'Your Lesson Is Confirmed'
      : event === 'cancelled'
        ? 'Your Lesson Has Been Cancelled'
        : 'Booking Request Received';
  const intro =
    event === 'confirmed'
      ? 'Kaz has confirmed your driving lesson with FisaDrive. Please remember to give at least 48 hours notice if you need to reschedule or cancel.'
      : event === 'cancelled'
        ? 'Your driving lesson booking has been cancelled and the time slot has been released. You can book a new lesson anytime on the FisaDrive website.'
        : 'Thank you for booking with FisaDrive. Your request has been received and Kaz will confirm your lesson shortly.';

  const unit = booking.durationHours === 1 ? 'hr' : 'hrs';
  const timeRange = `${booking.time} – ${booking.endTime} (${booking.durationHours} ${unit})`;
  const readableDate = formatDateReadableServer(booking.date);
  const fullAddress = [booking.address1, booking.city, booking.postcode].filter(Boolean).join(', ');
  const contactPhone = '07429 494 921';
  const contactEmail = (process.env.BUSINESS_EMAIL || DEFAULT_BUSINESS_EMAIL).trim();

  const lines = [
    `Hi ${booking.name},`,
    '',
    intro,
    '',
    `Reference: ${booking.reference}`,
    `Course: ${booking.service}`,
    `Date: ${readableDate}`,
    `Lesson Time: ${timeRange}`,
    `Pick-Up Address: ${fullAddress}`,
  ];
  if (booking.notes) lines.push(`Notes: ${booking.notes}`);
  lines.push('', `Questions? Call or WhatsApp Kaz on ${contactPhone} or reply to ${contactEmail}.`);

  const rows: Array<[string, string]> = [
    ['Reference', booking.reference],
    ['Course', booking.service],
    ['Date', readableDate],
    ['Lesson Time', timeRange],
    ['Pick-Up Address', fullAddress],
  ];
  if (booking.notes) rows.push(['Notes', booking.notes]);

  const tableRowsHtml = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e4e9;color:#5b606a;font-size:13px;width:140px;">${escapeHtml(
          label
        )}</td><td style="padding:8px 12px;border-bottom:1px solid #e2e4e9;color:#16161d;font-size:13px;font-weight:600;">${escapeHtml(
          value
        )}</td></tr>`
    )
    .join('');

  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;background:#fafafa;padding:24px;color:#16161d;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e4e9;border-radius:4px;overflow:hidden;">
      <div style="background:#16161d;color:#ffffff;padding:18px 20px;">
        <div style="font-size:12px;color:#f7b91a;font-weight:bold;letter-spacing:0.06em;text-transform:uppercase;">FisaDrive</div>
        <h2 style="margin:4px 0 0;font-size:20px;">${escapeHtml(headline)}</h2>
      </div>
      <div style="padding:16px 20px 8px;font-size:14px;line-height:1.5;color:#16161d;">
        <p style="margin:0 0 8px;">Hi ${escapeHtml(booking.name)},</p>
        <p style="margin:0 0 12px;color:#4a4f59;">${escapeHtml(intro)}</p>
      </div>
      <table style="width:100%;border-collapse:collapse;">${tableRowsHtml}</table>
      <div style="padding:14px 20px;font-size:12px;color:#5b606a;background:#fafafa;">
        Need help? Call or WhatsApp Kaz on <strong>${escapeHtml(contactPhone)}</strong> or email <strong>${escapeHtml(contactEmail)}</strong>.
      </div>
    </div>
  </body></html>`;

  const subject = `FisaDrive — ${headline} (${booking.reference})`;
  return { subject, text: lines.join('\n'), html };
}

async function sendResendEmail(
  toEmail: string,
  message: { subject: string; text: string; html: string },
  replyToEmail?: string
): Promise<ChannelResult> {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const fromEmail = (process.env.RESEND_FROM_EMAIL || 'FisaDrive Bookings <onboarding@resend.dev>').trim();

  if (!apiKey) {
    return 'not_configured';
  }
  if (!/^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/.test(toEmail)) {
    console.error('Invalid recipient email configuration.');
    return 'failed';
  }

  const payload: Record<string, unknown> = {
    from: fromEmail,
    to: [toEmail],
    subject: message.subject,
    text: message.text,
    html: message.html,
  };
  if (replyToEmail && /^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/.test(replyToEmail)) {
    payload.reply_to = replyToEmail;
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error(`Email API returned HTTP ${res.status}`);
      return 'failed';
    }
    return 'sent';
  } catch (err) {
    console.error('Email notification request failed:', err instanceof Error ? err.message : err);
    return 'failed';
  }
}

async function sendBusinessEmailAlert(
  message: { subject: string; text: string; html: string },
  replyToEmail: string
): Promise<ChannelResult> {
  const toEmail = (process.env.BUSINESS_EMAIL || DEFAULT_BUSINESS_EMAIL).trim();
  return sendResendEmail(toEmail, message, replyToEmail);
}

const recentNotifications = new Map<
  string,
  { at: number; result: { whatsapp: ChannelResult; email: ChannelResult; learnerEmail: ChannelResult } }
>();
const NOTIFY_DEDUP_TTL_MS = 10 * 60 * 1000;
const NOTIFY_DEDUP_MAX = 500;

function pruneNotificationCache(now: number): void {
  for (const [k, v] of recentNotifications.entries()) {
    if (now - v.at > NOTIFY_DEDUP_TTL_MS) {
      recentNotifications.delete(k);
    }
  }
  while (recentNotifications.size > NOTIFY_DEDUP_MAX) {
    const oldestKey = recentNotifications.keys().next().value;
    if (!oldestKey) break;
    recentNotifications.delete(oldestKey);
  }
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  const port = Number(process.env.PORT || 3000);

  app.set('trust proxy', 1);

  // Serve uploaded student pass photos safely
  app.use(
    '/uploads',
    express.static(UPLOADS_ROOT, {
      maxAge: '7d',
      fallthrough: true,
    })
  );

  // Upload compressed student photo (authenticated FisaDrive instructor only)
  app.post(
    '/api/student-photos',
    express.raw({
      type: ['image/jpeg', 'image/png', 'image/webp'],
      limit: '2mb',
    }),
    async (req, res) => {
      const allowed = await verifyAdminRequest(req, res);
      if (!allowed) return;

      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: 'No image file provided.' });
        return;
      }

      const ext = detectImageExtension(body);
      if (!ext) {
        res.status(400).json({ error: 'Only JPEG, PNG, and WebP images are supported.' });
        return;
      }

      const filename = `student_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
      const targetPath = path.join(STORIES_DIR, filename);

      try {
        await fs.promises.writeFile(targetPath, body);
        res.status(201).json({ url: `/uploads/stories/${filename}` });
      } catch (err) {
        console.error('Failed to store student photo:', err);
        res.status(500).json({ error: 'Could not save uploaded photo.' });
      }
    }
  );

  // Delete uploaded student photo (authenticated FisaDrive instructor only)
  app.delete('/api/student-photos/:filename', async (req, res) => {
    const allowed = await verifyAdminRequest(req, res);
    if (!allowed) return;

    const rawName = String(req.params.filename || '');
    if (!/^[a-zA-Z0-9_.-]+$/.test(rawName)) {
      res.status(400).json({ error: 'Invalid filename.' });
      return;
    }

    const safeName = path.basename(rawName);
    const targetPath = path.join(STORIES_DIR, safeName);
    if (!targetPath.startsWith(STORIES_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid path.' });
      return;
    }

    try {
      await fs.promises.unlink(targetPath);
    } catch {
      // File may already be absent; return ok
    }
    res.json({ deleted: true });
  });

  // Notify business WhatsApp and Email with authoritative booking details from Firestore
  app.post('/api/bookings/notify', express.json({ limit: '16kb' }), async (req, res) => {
    const verified = await verifyBearerToken(req, res);
    if (!verified) return;

    const body = req.body as { bookingId?: unknown; event?: unknown } | null;
    const bookingId = typeof body?.bookingId === 'string' ? body.bookingId.trim() : '';
    const eventRaw = typeof body?.event === 'string' ? body.event.trim() : 'created';

    if (!/^[a-zA-Z0-9_-]{3,80}$/.test(bookingId)) {
      res.status(400).json({ error: 'Invalid booking identifier.' });
      return;
    }
    if (eventRaw !== 'created' && eventRaw !== 'confirmed' && eventRaw !== 'cancelled') {
      res.status(400).json({ error: 'Invalid notification event.' });
      return;
    }

    const event = eventRaw;
    const cacheKey = `${bookingId}:${event}`;
    const now = Date.now();
    pruneNotificationCache(now);

    const cached = recentNotifications.get(cacheKey);
    if (
      cached &&
      cached.result.whatsapp !== 'failed' &&
      cached.result.email !== 'failed' &&
      cached.result.learnerEmail !== 'failed'
    ) {
      if (
        cached.result.whatsapp === 'sent' ||
        cached.result.email === 'sent' ||
        cached.result.learnerEmail === 'sent'
      ) {
        res.json({ ...cached.result, deduplicated: true });
        return;
      }
    }

    let booking: AuthoritativeBooking | null;
    try {
      booking = await fetchBookingFromFirestore(bookingId, verified.idToken);
    } catch (err) {
      console.error('Could not load booking for notification:', err instanceof Error ? err.message : err);
      res.status(502).json({ error: 'Could not verify booking details.' });
      return;
    }

    if (!booking) {
      res.status(404).json({ error: 'Booking not found or access denied.' });
      return;
    }

    const isOwner = booking.userId === verified.payload.sub;
    const callerEmail = (verified.payload.email || '').toLowerCase();
    const isAdminCaller = Boolean(verified.payload.email_verified && ADMIN_EMAILS.has(callerEmail));
    if (!isOwner && !isAdminCaller) {
      res.status(403).json({ error: 'Not authorized to notify for this booking.' });
      return;
    }

    const businessMessage = buildNotificationMessage(booking, event);
    const learnerMessage = buildLearnerEmailMessage(booking, event);
    const businessReplyEmail = (process.env.BUSINESS_EMAIL || DEFAULT_BUSINESS_EMAIL).trim();
    const [whatsapp, email, learnerEmail] = await Promise.all([
      sendBusinessWhatsAppAlert(businessMessage.text),
      sendBusinessEmailAlert(businessMessage, booking.email),
      sendResendEmail(booking.email, learnerMessage, businessReplyEmail),
    ]);

    const result = { whatsapp, email, learnerEmail };
    if (whatsapp === 'sent' || email === 'sent' || learnerEmail === 'sent') {
      recentNotifications.set(cacheKey, { at: now, result });
    }
    res.json(result);
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`FisaDrive server listening on port ${port}`);
  });
}

void startServer();
