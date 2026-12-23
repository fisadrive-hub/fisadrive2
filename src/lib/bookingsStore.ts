import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import {
  OperationType,
  auth,
  db,
  handleFirestoreError,
} from './firebase';
import {
  CONTACT_INFO,
  MIN_BOOKING_LEAD_MINUTES,
  TURNAROUND_GAP_MINUTES,
} from '../data/fisadriveData';
import type {
  ApplicantProfile,
  BookingStatus,
  ExperienceLevel,
  LessonBooking,
  SessionDurationHours,
  SheffieldOrRotherham,
  TransmissionPreference,
} from '../types/booking';

export const TRAVEL_BUFFER_MINUTES = TURNAROUND_GAP_MINUTES;
export const BOOKING_LEAD_MINUTES = MIN_BOOKING_LEAD_MINUTES;
const SLOT_STEP_MINUTES = 30;
const TRAVEL_BUFFER_BLOCKS = Math.ceil(TRAVEL_BUFFER_MINUTES / SLOT_STEP_MINUTES);

export interface DateSlotAvailability {
  /** All blocked 30-minute slot starts (both booked lessons and travel buffers). */
  takenSlots: string[];
  /** 30-minute blocks occupied by actual driving lessons. */
  lessonSlots: string[];
  /** 30-minute blocks reserved as travel buffer after booked lessons. */
  bufferSlots: string[];
}

export type SlotAvailabilityStatus = 'available' | 'booked' | 'buffer' | 'conflict' | 'past';

const ALLOWED_SERVICES = [
  'Manual Lessons',
  'Automatic Lessons',
  'Intensive Course',
  'Advanced Training',
] as const;

export function buildSlotId(date: string, time: string): string {
  return `${date}_${time.replace(':', '-')}`;
}

export function timeStringToMinutes(time: string): number {
  const [hh, mm] = time.split(':').map((part) => Number(part));
  if (Number.isNaN(hh) || Number.isNaN(mm)) return 0;
  return hh * 60 + mm;
}

export function minutesToTimeString(totalMinutes: number): string {
  const normalized = ((totalMinutes % 1440) + 1440) % 1440;
  const hh = Math.floor(normalized / 60);
  const mm = normalized % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function normalizeDurationHours(value: unknown): SessionDurationHours {
  const num = Number(value);
  if (num === 2) return 2;
  if (num === 3) return 3;
  return 1;
}

export function computeLessonEndTime(
  startTime: string,
  durationHours: SessionDurationHours
): string {
  return minutesToTimeString(timeStringToMinutes(startTime) + durationHours * 60);
}

export function computeTravelBufferRange(
  startTime: string,
  durationHours?: number,
  endTime?: string
): { bufferStart: string; bufferEnd: string } {
  const hours = normalizeDurationHours(durationHours);
  const bufferStart = endTime || computeLessonEndTime(startTime, hours);
  const bufferEnd = minutesToTimeString(
    timeStringToMinutes(bufferStart) + TRAVEL_BUFFER_MINUTES
  );
  return { bufferStart, bufferEnd };
}

/**
 * Returns every 30-minute block occupied by a lesson plus the mandatory 30-minute
 * travel buffer before the next booking can start.
 * Example: 1 hr at 09:00 -> ['09:00', '09:30', '10:00'] so 10:30 is next open start.
 */
export function buildOccupiedSlotTimes(
  startTime: string,
  durationHours: SessionDurationHours
): string[] {
  const startMin = timeStringToMinutes(startTime);
  const lessonBlocks = (durationHours * 60) / SLOT_STEP_MINUTES;
  const blockCount = lessonBlocks + TRAVEL_BUFFER_BLOCKS;
  const slots: string[] = [];
  for (let i = 0; i < blockCount; i++) {
    slots.push(minutesToTimeString(startMin + i * SLOT_STEP_MINUTES));
  }
  return slots;
}

export function isStartTimeAvailable(
  startTime: string,
  durationHours: SessionDurationHours,
  takenSlots: string[]
): boolean {
  const takenSet = new Set(takenSlots);
  const needed = buildOccupiedSlotTimes(startTime, durationHours);
  return !needed.some((slot) => takenSet.has(slot));
}

export function formatLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isSlotPastLeadTime(
  dateIso: string,
  slotTime: string,
  now: Date = new Date(),
  leadMinutes: number = BOOKING_LEAD_MINUTES
): boolean {
  const dateParts = dateIso.split('-').map((p) => Number(p));
  const timeParts = slotTime.split(':').map((p) => Number(p));
  if (
    dateParts.length !== 3 ||
    timeParts.length !== 2 ||
    dateParts.some(Number.isNaN) ||
    timeParts.some(Number.isNaN)
  ) {
    return false;
  }
  const slotDate = new Date(
    dateParts[0],
    dateParts[1] - 1,
    dateParts[2],
    timeParts[0],
    timeParts[1],
    0,
    0
  );
  return slotDate.getTime() >= now.getTime() + leadMinutes * 60_000;
}

export function getSlotAvailabilityStatus(
  startTime: string,
  durationHours: SessionDurationHours,
  availability: DateSlotAvailability,
  dateIso?: string,
  now?: Date
): SlotAvailabilityStatus {
  if (dateIso && !isSlotPastLeadTime(dateIso, startTime, now)) {
    return 'past';
  }
  const lessonSet = new Set(availability.lessonSlots);
  const bufferSet = new Set(availability.bufferSlots);
  if (lessonSet.has(startTime)) return 'booked';
  if (bufferSet.has(startTime)) return 'buffer';
  if (!isStartTimeAvailable(startTime, durationHours, availability.takenSlots)) {
    return 'conflict';
  }
  return 'available';
}

/**
 * Classifies Firestore availability docs into lesson blocks and 30-minute travel
 * buffer blocks. All FisaDrive lessons are whole hours (2, 4, or 6 half-hour blocks),
 * so a booking with an odd count (3, 5, 7) already includes its trailing 30-minute
 * travel buffer lock. If a legacy booking has an even count (no trailing buffer lock),
 * its trailing 30-minute travel buffer is derived automatically.
 */
export function classifyAvailabilityDocs(
  entries: Array<{ time: string; bookingId?: string }>
): DateSlotAvailability {
  const lessonSet = new Set<string>();
  const bufferSet = new Set<string>();
  const byBooking = new Map<string, string[]>();

  for (const entry of entries) {
    if (!entry.time) continue;
    const key = entry.bookingId || `__anon_${entry.time}`;
    const list = byBooking.get(key);
    if (list) {
      list.push(entry.time);
    } else {
      byBooking.set(key, [entry.time]);
    }
  }

  for (const [key, times] of byBooking.entries()) {
    const uniqueSorted = Array.from(new Set(times)).sort(
      (a, b) => timeStringToMinutes(a) - timeStringToMinutes(b)
    );
    if (uniqueSorted.length === 0) continue;

    if (key.startsWith('__anon_')) {
      for (const t of uniqueSorted) lessonSet.add(t);
      continue;
    }

    const isContiguous = uniqueSorted.every((t, idx) => {
      if (idx === 0) return true;
      return (
        timeStringToMinutes(t) - timeStringToMinutes(uniqueSorted[idx - 1]) ===
        SLOT_STEP_MINUTES
      );
    });

    if (isContiguous && uniqueSorted.length >= 3 && uniqueSorted.length % 2 === 1) {
      // Standard buffered booking: last block(s) are the 30-minute travel buffer
      const bufferStartIdx = uniqueSorted.length - TRAVEL_BUFFER_BLOCKS;
      uniqueSorted.slice(0, bufferStartIdx).forEach((t) => lessonSet.add(t));
      uniqueSorted.slice(bufferStartIdx).forEach((t) => bufferSet.add(t));
    } else {
      // Legacy booking without trailing buffer lock: derive 30-minute travel buffer after end
      uniqueSorted.forEach((t) => lessonSet.add(t));
      const lastMin = timeStringToMinutes(uniqueSorted[uniqueSorted.length - 1]);
      for (let i = 1; i <= TRAVEL_BUFFER_BLOCKS; i++) {
        bufferSet.add(minutesToTimeString(lastMin + i * SLOT_STEP_MINUTES));
      }
    }
  }

  // If another lesson starts directly inside a derived buffer slot, keep it marked as booked
  for (const t of lessonSet) {
    bufferSet.delete(t);
  }

  const takenSet = new Set<string>([...lessonSet, ...bufferSet]);
  const sortTimes = (items: Set<string>) =>
    Array.from(items).sort((a, b) => timeStringToMinutes(a) - timeStringToMinutes(b));

  return {
    takenSlots: sortTimes(takenSet),
    lessonSlots: sortTimes(lessonSet),
    bufferSlots: sortTimes(bufferSet),
  };
}

export function formatBookingTimeRange(
  startTime: string,
  durationHours?: number,
  endTime?: string
): string {
  const hours = normalizeDurationHours(durationHours);
  const computedEnd = endTime || computeLessonEndTime(startTime, hours);
  const unit = hours === 1 ? 'hr' : 'hrs';
  return `${startTime} – ${computedEnd} (${hours} ${unit})`;
}

export function formatReadableDate(isoDate: string): string {
  const parsed = new Date(`${isoDate}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export interface BookingSummaryExtras {
  heading?: string;
  transmissionPreference?: TransmissionPreference;
  experienceLevel?: ExperienceLevel;
}

export type NotificationChannelStatus = 'sent' | 'not_configured' | 'failed';

export interface BookingNotificationResult {
  whatsapp: NotificationChannelStatus;
  email: NotificationChannelStatus;
  learnerEmail: NotificationChannelStatus;
}

function formatExperienceLabel(level?: ExperienceLevel): string {
  if (level === 'some') return 'Some Previous Lessons';
  if (level === 'test-ready') return 'Near Test Ready';
  if (level === 'complete') return 'Complete Beginner';
  return '';
}

export function buildFullBookingSummaryText(
  booking: LessonBooking,
  extras?: BookingSummaryExtras
): string {
  const heading = extras?.heading || 'New Booking Request';
  const buf = computeTravelBufferRange(booking.time, booking.durationHours, booking.endTime);
  const fullAddress = [booking.address1, booking.city, booking.postcode].filter(Boolean).join(', ');
  const expLabel = formatExperienceLabel(extras?.experienceLevel);

  const lines = [
    `FisaDrive — ${heading}`,
    `Reference: ${booking.reference}`,
    `Status: ${booking.status.toUpperCase()}`,
    '',
    `Course: ${booking.service}`,
    `Date: ${formatReadableDate(booking.date)}`,
    `Lesson Time: ${formatBookingTimeRange(booking.time, booking.durationHours, booking.endTime)}`,
    `Travel Buffer: ${buf.bufferStart} – ${buf.bufferEnd} (${TRAVEL_BUFFER_MINUTES} min)`,
    '',
    `Learner: ${booking.name}`,
    `Phone: ${booking.phone}`,
    `Email: ${booking.email}`,
    `Pick-Up Address: ${fullAddress}`,
  ];

  if (extras?.transmissionPreference) {
    lines.push(`Transmission: ${extras.transmissionPreference}`);
  }
  if (expLabel) {
    lines.push(`Experience: ${expLabel}`);
  }
  if (booking.notes) {
    lines.push(`Notes: ${booking.notes}`);
  }

  return lines.join('\n');
}

export function buildWhatsAppUrl(message: string): string {
  return `${CONTACT_INFO.whatsappBase}?text=${encodeURIComponent(message)}`;
}

export function buildBusinessWhatsAppBookingUrl(
  booking: LessonBooking,
  extras?: BookingSummaryExtras
): string {
  return buildWhatsAppUrl(buildFullBookingSummaryText(booking, extras));
}

export function buildBusinessEmailBookingUrl(
  booking: LessonBooking,
  extras?: BookingSummaryExtras
): string {
  const heading = extras?.heading || 'Booking Request';
  const subject = `[FisaDrive] ${heading}: ${booking.reference} — ${booking.name} (${booking.date} ${booking.time})`;
  const body = buildFullBookingSummaryText(booking, extras);
  return `mailto:${CONTACT_INFO.email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export function buildStudentEmailBookingUrl(
  booking: LessonBooking,
  extras?: BookingSummaryExtras
): string {
  const heading = extras?.heading || 'Lesson Booking Details';
  const subject = `FisaDrive ${heading} — ${booking.reference}`;
  const body = buildFullBookingSummaryText(booking, extras);
  return `mailto:${encodeURIComponent(booking.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export function buildAllBookingsDigestText(
  bookings: LessonBooking[],
  label = 'Bookings Schedule'
): string {
  const header = `FisaDrive — ${label} (${bookings.length})`;
  const sections = bookings.map((b, idx) => {
    const buf = computeTravelBufferRange(b.time, b.durationHours, b.endTime);
    const fullAddress = [b.address1, b.city, b.postcode].filter(Boolean).join(', ');
    const lines = [
      `${idx + 1}. ${b.reference} [${b.status.toUpperCase()}] — ${b.service}`,
      `Date: ${formatReadableDate(b.date)}`,
      `Time: ${formatBookingTimeRange(b.time, b.durationHours, b.endTime)} | Buffer: ${buf.bufferStart}–${buf.bufferEnd}`,
      `Learner: ${b.name} | ${b.phone} | ${b.email}`,
      `Pick-Up: ${fullAddress}`,
    ];
    if (b.notes) lines.push(`Notes: ${b.notes}`);
    return lines.join('\n');
  });
  return [header, '', ...sections.map((s) => `${s}\n`)].join('\n').trim();
}

export function buildAllBookingsWhatsAppUrl(
  bookings: LessonBooking[],
  label = 'Bookings Schedule'
): string {
  return buildWhatsAppUrl(buildAllBookingsDigestText(bookings, label));
}

export function buildAllBookingsEmailUrl(
  bookings: LessonBooking[],
  label = 'Bookings Schedule'
): string {
  const subject = `[FisaDrive] ${label} (${bookings.length} bookings)`;
  const body = buildAllBookingsDigestText(bookings, label);
  return `mailto:${CONTACT_INFO.email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export async function notifyBusinessOfBooking(
  bookingId: string,
  event: 'created' | 'confirmed' | 'cancelled'
): Promise<BookingNotificationResult> {
  const user = auth.currentUser;
  if (!user) {
    return { whatsapp: 'failed', email: 'failed', learnerEmail: 'failed' };
  }

  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/bookings/notify', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bookingId, event }),
    });
    if (!res.ok) {
      return { whatsapp: 'failed', email: 'failed', learnerEmail: 'failed' };
    }
    const data = (await res.json()) as Partial<BookingNotificationResult>;
    const normalize = (v: unknown): NotificationChannelStatus =>
      v === 'sent' || v === 'not_configured' || v === 'failed' ? v : 'failed';
    return {
      whatsapp: normalize(data.whatsapp),
      email: normalize(data.email),
      learnerEmail: normalize(data.learnerEmail),
    };
  } catch {
    return { whatsapp: 'failed', email: 'failed', learnerEmail: 'failed' };
  }
}

function timestampToIso(value: unknown): string {
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

export async function ensureUserAccountDoc(user: User): Promise<void> {
  const userPath = `users/${user.uid}`;
  const userRef = doc(db, 'users', user.uid);
  const displayName = (user.displayName || user.email?.split('@')[0] || 'Applicant')
    .trim()
    .slice(0, 100);
  const safeDisplayName = displayName || 'Applicant';
  const photoURL = (user.photoURL || '').trim().slice(0, 500);

  try {
    const snap = await getDoc(userRef);
    if (!snap.exists()) {
      const payload: Record<string, unknown> = {
        uid: user.uid,
        displayName: safeDisplayName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (photoURL) payload.photoURL = photoURL;
      await setDoc(userRef, payload);
      return;
    }

    const existing = snap.data();
    const allowedKeys = new Set(['uid', 'displayName', 'photoURL', 'createdAt', 'updatedAt']);
    const existingKeys = Object.keys(existing);
    const isConformingDoc =
      existing.uid === user.uid &&
      typeof existing.displayName === 'string' &&
      existing.displayName.length >= 1 &&
      existing.createdAt instanceof Timestamp &&
      existing.updatedAt instanceof Timestamp &&
      existingKeys.every((k) => allowedKeys.has(k));

    if (!isConformingDoc) {
      const normalizedPayload: Record<string, unknown> = {
        uid: user.uid,
        displayName: safeDisplayName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (photoURL) normalizedPayload.photoURL = photoURL;
      await setDoc(userRef, normalizedPayload);
      return;
    }

    const needsSync =
      existing.displayName !== safeDisplayName ||
      (photoURL && existing.photoURL !== photoURL);

    if (needsSync) {
      const updatePayload: Record<string, unknown> = {
        displayName: safeDisplayName || existing.displayName || 'Applicant',
        updatedAt: serverTimestamp(),
      };
      if (photoURL) updatePayload.photoURL = photoURL;
      await updateDoc(userRef, updatePayload);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export async function fetchApplicantProfile(
  uid: string
): Promise<ApplicantProfile | null> {
  const path = `users/${uid}/private/applicant`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'private', 'applicant'));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      userId: String(data.userId || uid),
      fullName: String(data.fullName || ''),
      email: String(data.email || ''),
      phone: String(data.phone || ''),
      address1: data.address1 ? String(data.address1) : '',
      city: (data.city === 'Rotherham' ? 'Rotherham' : 'Sheffield') as SheffieldOrRotherham,
      postcode: String(data.postcode || ''),
      transmissionPreference: (data.transmissionPreference === 'Automatic'
        ? 'Automatic'
        : 'Manual') as TransmissionPreference,
      experienceLevel: (['complete', 'some', 'test-ready'].includes(String(data.experienceLevel))
        ? data.experienceLevel
        : 'complete') as ExperienceLevel,
      updatedAt: timestampToIso(data.updatedAt),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveApplicantProfile(
  uid: string,
  profile: Omit<ApplicantProfile, 'userId' | 'updatedAt'>
): Promise<ApplicantProfile> {
  const path = `users/${uid}/private/applicant`;
  const cleanPostcode = profile.postcode
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, '')
    .slice(0, 12);

  const sanitized: Record<string, unknown> = {
    userId: uid,
    fullName: profile.fullName.trim().slice(0, 100),
    email: profile.email.trim().slice(0, 150),
    phone: profile.phone.trim().slice(0, 30),
    city: profile.city === 'Rotherham' ? 'Rotherham' : 'Sheffield',
    postcode: cleanPostcode,
    transmissionPreference:
      profile.transmissionPreference === 'Automatic' ? 'Automatic' : 'Manual',
    experienceLevel: ['complete', 'some', 'test-ready'].includes(profile.experienceLevel)
      ? profile.experienceLevel
      : 'complete',
    updatedAt: serverTimestamp(),
  };

  const addr = profile.address1.trim().slice(0, 150);
  if (addr.length < 5) {
    throw new Error('Please enter your full pick-up street address.');
  }
  if (cleanPostcode.replace(/\s+/g, '').length < 5) {
    throw new Error('Please enter a valid full UK postcode.');
  }
  sanitized.address1 = addr;

  try {
    const profileRef = doc(db, 'users', uid, 'private', 'applicant');
    const existingSnap = await getDoc(profileRef);
    if (existingSnap.exists()) {
      await updateDoc(profileRef, sanitized);
    } else {
      await setDoc(profileRef, sanitized);
    }

    return {
      userId: uid,
      fullName: String(sanitized.fullName),
      email: String(sanitized.email),
      phone: String(sanitized.phone),
      address1: addr,
      city: sanitized.city as SheffieldOrRotherham,
      postcode: String(sanitized.postcode),
      transmissionPreference: sanitized.transmissionPreference as TransmissionPreference,
      experienceLevel: sanitized.experienceLevel as ExperienceLevel,
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function fetchSlotAvailabilityForDate(
  date: string
): Promise<DateSlotAvailability> {
  const path = 'availability';
  try {
    const q = query(
      collection(db, path),
      where('date', '==', date),
      limit(50)
    );
    const snap = await getDocs(q);
    const entries = snap.docs.map((d) => {
      const data = d.data();
      return {
        time: String(data.time || ''),
        bookingId: data.bookingId ? String(data.bookingId) : undefined,
      };
    });
    return classifyAvailabilityDocs(entries);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchTakenSlotsForDate(date: string): Promise<string[]> {
  const availability = await fetchSlotAvailabilityForDate(date);
  return availability.takenSlots;
}

export interface CreateBookingInput {
  name: string;
  email: string;
  phone: string;
  address1: string;
  city: SheffieldOrRotherham;
  postcode: string;
  service: string;
  date: string;
  time: string;
  durationHours: SessionDurationHours;
  notes?: string;
}

export async function createAtomicLessonBooking(
  input: CreateBookingInput
): Promise<LessonBooking> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Please sign in with Google to book a lesson.');
  }

  const cleanPostcode = input.postcode
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, '')
    .slice(0, 12);
  const safeService = ALLOWED_SERVICES.includes(
    input.service as (typeof ALLOWED_SERVICES)[number]
  )
    ? input.service
    : 'Manual Lessons';

  const durationHours = normalizeDurationHours(input.durationHours);
  const endTime = computeLessonEndTime(input.time, durationHours);
  const occupiedTimes = buildOccupiedSlotTimes(input.time, durationHours);

  const bookingId = `bk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const reference = `FD-${Math.floor(100000 + Math.random() * 900000)}`;

  const bookingPayload: Record<string, unknown> = {
    userId: uid,
    reference,
    name: input.name.trim().slice(0, 100),
    email: input.email.trim().slice(0, 150),
    phone: input.phone.trim().slice(0, 30),
    city: input.city === 'Rotherham' ? 'Rotherham' : 'Sheffield',
    postcode: cleanPostcode,
    service: safeService,
    date: input.date,
    time: input.time,
    endTime,
    durationHours,
    status: 'pending',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const cleanAddress = input.address1.trim().slice(0, 150);
  if (cleanAddress.length < 5) {
    throw new Error('Please enter your full pick-up street address.');
  }
  if (cleanPostcode.replace(/\s+/g, '').length < 5) {
    throw new Error('Please enter a valid full UK postcode.');
  }
  bookingPayload.address1 = cleanAddress;

  const cleanNotes = (input.notes || '').trim().slice(0, 400);
  if (cleanNotes) bookingPayload.notes = cleanNotes;

  try {
    if (!isSlotPastLeadTime(input.date, input.time)) {
      throw new Error('LEAD_TIME_NOT_MET');
    }

    // Verify buffered availability first so legacy bookings missing a lock still enforce 30-min travel buffer
    const dateAvailability = await fetchSlotAvailabilityForDate(input.date);
    if (!isStartTimeAvailable(input.time, durationHours, dateAvailability.takenSlots)) {
      throw new Error('SLOT_TAKEN');
    }

    const slotLocks = occupiedTimes.map((slotTime) => ({
      time: slotTime,
      ref: doc(db, 'availability', buildSlotId(input.date, slotTime)),
    }));

    const existingSnaps = await Promise.all(slotLocks.map((s) => getDoc(s.ref)));
    if (existingSnaps.some((snap) => snap.exists())) {
      throw new Error('SLOT_TAKEN');
    }

    const batch = writeBatch(db);
    batch.set(doc(db, 'bookings', bookingId), bookingPayload);
    for (const lock of slotLocks) {
      batch.set(lock.ref, {
        date: input.date,
        time: lock.time,
        bookingId,
        createdAt: serverTimestamp(),
      });
    }
    await batch.commit();

    return {
      id: bookingId,
      userId: uid,
      reference,
      name: String(bookingPayload.name),
      email: String(bookingPayload.email),
      phone: String(bookingPayload.phone),
      address1: cleanAddress,
      city: bookingPayload.city as SheffieldOrRotherham,
      postcode: cleanPostcode,
      service: safeService,
      date: input.date,
      time: input.time,
      endTime,
      durationHours,
      status: 'pending',
      notes: cleanNotes || undefined,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'SLOT_TAKEN' || error.message === 'LEAD_TIME_NOT_MET')
    ) {
      throw error;
    }
    handleFirestoreError(error, OperationType.WRITE, `bookings/${bookingId}`);
  }
}

function mapDocToBooking(id: string, data: Record<string, unknown>): LessonBooking {
  const durationHours = normalizeDurationHours(data.durationHours);
  const startTime = String(data.time || '');
  const endTime = data.endTime
    ? String(data.endTime)
    : startTime
      ? computeLessonEndTime(startTime, durationHours)
      : '';

  return {
    id,
    userId: String(data.userId || ''),
    reference: String(data.reference || ''),
    name: String(data.name || ''),
    email: String(data.email || ''),
    phone: String(data.phone || ''),
    address1: data.address1 ? String(data.address1) : '',
    city: (data.city === 'Rotherham' ? 'Rotherham' : 'Sheffield') as SheffieldOrRotherham,
    postcode: String(data.postcode || ''),
    service: String(data.service || 'Manual Lessons'),
    date: String(data.date || ''),
    time: startTime,
    endTime,
    durationHours,
    status: (['pending', 'confirmed', 'cancelled'].includes(String(data.status))
      ? data.status
      : 'pending') as BookingStatus,
    notes: data.notes ? String(data.notes) : undefined,
    createdAt: timestampToIso(data.createdAt),
    updatedAt: timestampToIso(data.updatedAt),
  };
}

export async function fetchMyBookings(uid: string): Promise<LessonBooking[]> {
  const path = 'bookings';
  try {
    const q = query(
      collection(db, path),
      where('userId', '==', uid),
      limit(200)
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => mapDocToBooking(d.id, d.data() as Record<string, unknown>))
      .sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchAllBookingsForAdmin(
  pageSize = 100
): Promise<LessonBooking[]> {
  const path = 'bookings';
  try {
    const q = query(
      collection(db, path),
      orderBy('createdAt', 'desc'),
      limit(pageSize)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) =>
      mapDocToBooking(d.id, d.data() as Record<string, unknown>)
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export function subscribeToAdminBookings(
  pageSize: number,
  onUpdate: (bookings: LessonBooking[]) => void,
  onError: (error: unknown) => void
): () => void {
  const q = query(
    collection(db, 'bookings'),
    orderBy('createdAt', 'desc'),
    limit(pageSize)
  );
  return onSnapshot(
    q,
    (snap) => {
      onUpdate(
        snap.docs.map((d) =>
          mapDocToBooking(d.id, d.data() as Record<string, unknown>)
        )
      );
    },
    (error) => {
      console.error('Live admin bookings subscription error:', error);
      onError(error);
    }
  );
}

async function deleteBookingAvailabilityLocks(
  booking: LessonBooking,
  batch: ReturnType<typeof writeBatch>
): Promise<void> {
  const q = query(
    collection(db, 'availability'),
    where('bookingId', '==', booking.id),
    limit(10)
  );
  const snap = await getDocs(q);
  for (const docSnap of snap.docs) {
    batch.delete(docSnap.ref);
  }
}

export async function cancelLessonBooking(booking: LessonBooking): Promise<void> {
  const bookingPath = `bookings/${booking.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'bookings', booking.id), {
      status: 'cancelled',
      updatedAt: serverTimestamp(),
    });
    await deleteBookingAvailabilityLocks(booking, batch);
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, bookingPath);
  }
}

export async function updateBookingStatusAsAdmin(
  booking: LessonBooking,
  nextStatus: 'confirmed' | 'cancelled'
): Promise<void> {
  const bookingPath = `bookings/${booking.id}`;
  try {
    if (nextStatus === 'cancelled') {
      const batch = writeBatch(db);
      batch.update(doc(db, 'bookings', booking.id), {
        status: 'cancelled',
        updatedAt: serverTimestamp(),
      });
      await deleteBookingAvailabilityLocks(booking, batch);
      await batch.commit();
      return;
    }

    await updateDoc(doc(db, 'bookings', booking.id), {
      status: 'confirmed',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, bookingPath);
  }
}
