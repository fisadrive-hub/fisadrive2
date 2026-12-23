import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  db,
  handleFirestoreError,
} from './firebase';
import type { SheffieldOrRotherham, StudentStory } from '../types/booking';

const COLLECTION = 'studentStories';

function timestampToIso(value: unknown): string {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

export async function fetchStudentStories(): Promise<StudentStory[]> {
  try {
    const q = query(
      collection(db, COLLECTION),
      orderBy('createdAt', 'desc'),
      limit(24)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        studentName: String(data.studentName || ''),
        location: (data.location === 'Rotherham'
          ? 'Rotherham'
          : 'Sheffield') as SheffieldOrRotherham,
        passResult: String(data.passResult || ''),
        comment: String(data.comment || ''),
        rating: Number(data.rating || 5),
        photoUrl: data.photoUrl ? String(data.photoUrl) : undefined,
        createdByUid: String(data.createdByUid || ''),
        createdAt: timestampToIso(data.createdAt),
        updatedAt: timestampToIso(data.updatedAt),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, COLLECTION);
  }
}

const MAX_DATA_URL_LENGTH = 380_000;

async function compressImageToDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read the selected image file.'));
      el.src = objectUrl;
    });

    const attempts: Array<{ maxEdge: number; quality: number }> = [
      { maxEdge: 880, quality: 0.8 },
      { maxEdge: 760, quality: 0.72 },
      { maxEdge: 640, quality: 0.65 },
      { maxEdge: 520, quality: 0.58 },
    ];

    for (const attempt of attempts) {
      const scale = Math.min(1, attempt.maxEdge / Math.max(img.width, img.height));
      const width = Math.max(1, Math.round(img.width * scale));
      const height = Math.max(1, Math.round(img.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Image compression is unavailable in this browser.');
      }
      ctx.drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', attempt.quality);
      if (dataUrl.length <= MAX_DATA_URL_LENGTH) {
        return dataUrl;
      }
    }

    throw new Error('Selected photo is too large. Please choose a smaller image.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function sanitizePhotoUrl(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (
    /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed) &&
    trimmed.length <= 450_000
  ) {
    return trimmed;
  }
  if (/^(https:\/\/|\/).+/.test(trimmed) && trimmed.length <= 500) {
    return trimmed;
  }
  return '';
}

/**
 * Compresses the photo in-browser into a persistent data URL stored directly in
 * Firestore with the student story—no local server disk folder required.
 */
export async function uploadStudentPhotoFile(file: File): Promise<string> {
  if (!auth.currentUser) {
    throw new Error('Please sign in first.');
  }
  return compressImageToDataUrl(file);
}

export interface CreateStudentStoryInput {
  studentName: string;
  location: SheffieldOrRotherham;
  passResult: string;
  comment: string;
  rating: number;
  photoUrl?: string;
}

export async function createStudentStory(
  input: CreateStudentStoryInput
): Promise<StudentStory> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Please sign in with your instructor Google account.');
  }

  const storyId = `story_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const safeRating = Math.min(5, Math.max(1, Math.round(input.rating)));
  const cleanPhoto = sanitizePhotoUrl(input.photoUrl);

  const payload: Record<string, unknown> = {
    studentName: input.studentName.trim().slice(0, 80),
    location: input.location === 'Rotherham' ? 'Rotherham' : 'Sheffield',
    passResult: input.passResult.trim().slice(0, 80),
    comment: input.comment.trim().slice(0, 500),
    rating: safeRating,
    createdByUid: uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  if (cleanPhoto) {
    payload.photoUrl = cleanPhoto;
  }

  try {
    await setDoc(doc(db, COLLECTION, storyId), payload);
    return {
      id: storyId,
      studentName: String(payload.studentName),
      location: payload.location as SheffieldOrRotherham,
      passResult: String(payload.passResult),
      comment: String(payload.comment),
      rating: safeRating,
      photoUrl: cleanPhoto || undefined,
      createdByUid: uid,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${COLLECTION}/${storyId}`);
  }
}

export async function deleteStudentStory(story: StudentStory): Promise<void> {
  const path = `${COLLECTION}/${story.id}`;
  try {
    await deleteDoc(doc(db, COLLECTION, story.id));

    if (story.photoUrl?.startsWith('/uploads/stories/') && auth.currentUser) {
      const filename = story.photoUrl.split('/').pop();
      if (filename) {
        const idToken = await auth.currentUser.getIdToken();
        await fetch(`/api/student-photos/${encodeURIComponent(filename)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${idToken}` },
        }).catch(() => {});
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
