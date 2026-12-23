import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  Camera,
  CheckCircle2,
  Clock,
  Loader2,
  LogIn,
  Mail,
  MapPin,
  MessageCircle,
  Phone,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { CONTACT_INFO } from '../data/fisadriveData';
import {
  TRAVEL_BUFFER_MINUTES,
  buildAllBookingsEmailUrl,
  buildAllBookingsWhatsAppUrl,
  buildBusinessWhatsAppBookingUrl,
  buildStudentEmailBookingUrl,
  computeTravelBufferRange,
  formatBookingTimeRange,
  formatReadableDate,
  notifyBusinessOfBooking,
  subscribeToAdminBookings,
  updateBookingStatusAsAdmin,
} from '../lib/bookingsStore';
import type { LessonBooking } from '../types/booking';
import { AuthErrorBanner } from './AuthErrorBanner';
import { StudentStoriesUploader } from './StudentStoriesUploader';

interface AdminBookingsViewProps {
  initialSection?: 'bookings' | 'stories';
  onBackHome: () => void;
  onBookingsMutated: () => void;
  onStoriesMutated: () => void;
}

export const AdminBookingsView: React.FC<AdminBookingsViewProps> = ({
  initialSection = 'bookings',
  onBackHome,
  onBookingsMutated,
  onStoriesMutated,
}) => {
  const { user, authReady, signingIn, isAdmin, signInWithGoogle, signOutUser } = useAuth();
  const [section, setSection] = useState<'bookings' | 'stories'>(initialSection);
  const [bookings, setBookings] = useState<LessonBooking[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [pageSize, setPageSize] = useState(100);
  const [sortBy, setSortBy] = useState<'newest' | 'lessonDate'>('newest');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [tab, setTab] = useState<'pending' | 'confirmed' | 'cancelled' | 'all'>('pending');

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (!authReady || !isAdmin) return;
    setLoading(true);
    setLoadError('');
    const unsubscribe = subscribeToAdminBookings(
      pageSize,
      (list) => {
        setBookings(list);
        setLoading(false);
      },
      () => {
        setLoadError('Could not load live bookings right now. Please refresh and try again.');
        setLoading(false);
      }
    );
    return unsubscribe;
  }, [authReady, isAdmin, pageSize]);

  const counts = useMemo(
    () => ({
      pending: bookings.filter((b) => b.status === 'pending').length,
      confirmed: bookings.filter((b) => b.status === 'confirmed').length,
      cancelled: bookings.filter((b) => b.status === 'cancelled').length,
      all: bookings.length,
    }),
    [bookings]
  );

  const visible = useMemo(() => {
    const filtered = tab === 'all' ? bookings : bookings.filter((b) => b.status === tab);
    if (sortBy === 'lessonDate') {
      return [...filtered].sort((a, b) =>
        `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`)
      );
    }
    return [...filtered].sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }, [bookings, tab, sortBy]);

  const handleStatusChange = async (
    booking: LessonBooking,
    nextStatus: 'confirmed' | 'cancelled'
  ) => {
    setBusyId(booking.id);
    try {
      await updateBookingStatusAsAdmin(booking, nextStatus);
      setBookings((prev) =>
        prev.map((b) => (b.id === booking.id ? { ...b, status: nextStatus } : b))
      );
      void notifyBusinessOfBooking(booking.id, nextStatus);
      onBookingsMutated();
    } finally {
      setBusyId(null);
    }
  };

  if (!authReady) {
    return (
      <div className="container-fisa pt-32 pb-24 flex justify-center">
        <Loader2 className="w-7 h-7 animate-spin text-amber-dark" />
      </div>
    );
  }

  return (
    <div className="container-fisa pt-28 pb-20 lg:pt-32 min-h-[70vh]">
      <div className="max-w-5xl mx-auto">
        <button
          type="button"
          onClick={onBackHome}
          className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-charcoal mb-6 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to FisaDrive Home</span>
        </button>

        {!user ? (
          <div className="bg-surface border border-border rounded-sm p-10 text-center max-w-md mx-auto">
            <h1 className="font-display text-2xl font-bold text-charcoal mb-2">
              Instructor Portal
            </h1>
            <p className="text-sm text-muted-foreground mb-6">
              Sign in with your FisaDrive Google account (`fisadrive@gmail.com`) to manage lesson
              bookings or upload student pass photos and comments.
            </p>
            <AuthErrorBanner className="mb-5 text-left" />
            <button
              type="button"
              disabled={signingIn}
              onClick={() => void signInWithGoogle()}
              className="inline-flex items-center justify-center gap-2 bg-amber hover:bg-amber-dark text-charcoal font-display font-semibold uppercase tracking-wider text-sm px-6 py-3 rounded-sm cursor-pointer disabled:opacity-60"
            >
              {signingIn ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <LogIn className="w-4 h-4" />
              )}
              <span>Sign in with Google</span>
            </button>
          </div>
        ) : !isAdmin ? (
          <div className="bg-surface border border-border rounded-sm p-10 text-center max-w-md mx-auto">
            <h1 className="font-display text-2xl font-bold text-charcoal mb-2">
              Instructor Access Required
            </h1>
            <p className="text-sm text-muted-foreground mb-6">
              {user.email} does not have instructor portal permissions. Sign in with
              fisadrive@gmail.com.
            </p>
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="border border-border hover:border-charcoal text-charcoal text-sm px-5 py-2.5 rounded-sm cursor-pointer"
            >
              Sign out
            </button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-end justify-between gap-4 mb-8">
              <div>
                <h1 className="font-display text-3xl sm:text-4xl font-bold text-charcoal">
                  Instructor Portal
                </h1>
                <p className="text-sm text-muted-foreground mt-1">Signed in as {user.email}</p>
              </div>
              <button
                type="button"
                onClick={() => void signOutUser()}
                className="border border-border hover:border-charcoal text-charcoal text-sm px-4 py-2 rounded-sm cursor-pointer"
              >
                Sign out
              </button>
            </div>

            {/* Section Switch: Bookings vs Student Photos & Reviews */}
            <div className="inline-flex items-center gap-1 p-1 bg-muted rounded-sm border border-border mb-8">
              <button
                type="button"
                onClick={() => setSection('bookings')}
                className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-sm transition-colors cursor-pointer whitespace-nowrap ${
                  section === 'bookings'
                    ? 'bg-charcoal text-white'
                    : 'text-charcoal/80 hover:text-charcoal'
                }`}
              >
                <Calendar className="w-4 h-4" />
                <span>Lesson Bookings</span>
              </button>
              <button
                type="button"
                onClick={() => setSection('stories')}
                className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-sm transition-colors cursor-pointer whitespace-nowrap ${
                  section === 'stories'
                    ? 'bg-charcoal text-white'
                    : 'text-charcoal/80 hover:text-charcoal'
                }`}
              >
                <Camera className="w-4 h-4" />
                <span>Student Photos &amp; Comments</span>
              </button>
            </div>

            {section === 'stories' ? (
              <StudentStoriesUploader onStoriesChanged={onStoriesMutated} />
            ) : (
              <>
                <div className="grid grid-cols-3 gap-4 mb-8">
                  <div className="bg-surface border border-border rounded-sm p-5">
                    <p className="font-display text-3xl font-bold text-charcoal tabular-nums">
                      {counts.pending}
                    </p>
                    <p className="text-xs text-muted-foreground uppercase tracking-wider mt-1">
                      Needs Confirming
                    </p>
                  </div>
                  <div className="bg-surface border border-border rounded-sm p-5">
                    <p className="font-display text-3xl font-bold text-charcoal tabular-nums">
                      {counts.confirmed}
                    </p>
                    <p className="text-xs text-muted-foreground uppercase tracking-wider mt-1">
                      Confirmed
                    </p>
                  </div>
                  <div className="bg-surface border border-border rounded-sm p-5">
                    <p className="font-display text-3xl font-bold text-charcoal tabular-nums">
                      {counts.all}
                    </p>
                    <p className="text-xs text-muted-foreground uppercase tracking-wider mt-1">
                      Total Requests
                    </p>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
                  <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-muted rounded-sm border border-border self-start">
                    {(['pending', 'confirmed', 'cancelled', 'all'] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setTab(t)}
                        className={`px-4 py-1.5 text-sm font-medium rounded-sm capitalize transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                          tab === t ? 'bg-charcoal text-white' : 'text-charcoal/75 hover:text-charcoal'
                        }`}
                      >
                        {t} ({counts[t]})
                      </button>
                    ))}
                  </div>

                  {visible.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label="Sort bookings"
                        value={sortBy}
                        onChange={(e) =>
                          setSortBy(e.target.value as 'newest' | 'lessonDate')
                        }
                        className="px-3 py-2 text-xs font-medium bg-surface border border-border rounded-sm text-charcoal cursor-pointer"
                      >
                        <option value="newest">Newest requests first</option>
                        <option value="lessonDate">Sort by lesson date</option>
                      </select>
                      <a
                        href={buildAllBookingsWhatsAppUrl(
                          visible,
                          tab === 'all' ? 'All Bookings' : `${tab.charAt(0).toUpperCase()}${tab.slice(1)} Bookings`
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`Send these ${visible.length} booking(s) to WhatsApp Business (${CONTACT_INFO.primaryPhone})`}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#1D8A48] hover:bg-[#17723B] text-white rounded-sm whitespace-nowrap"
                      >
                        <MessageCircle className="w-3.5 h-3.5" />
                        <span>Send All to WhatsApp ({CONTACT_INFO.primaryPhone})</span>
                      </a>
                      <a
                        href={buildAllBookingsEmailUrl(
                          visible,
                          tab === 'all' ? 'All Bookings' : `${tab.charAt(0).toUpperCase()}${tab.slice(1)} Bookings`
                        )}
                        title={`Email these ${visible.length} booking(s) to ${CONTACT_INFO.email}`}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold border border-border hover:border-charcoal text-charcoal rounded-sm whitespace-nowrap"
                      >
                        <Mail className="w-3.5 h-3.5" />
                        <span>Email All</span>
                      </a>
                    </div>
                  )}
                </div>

                {loadError && (
                  <p
                    role="alert"
                    className="mb-4 text-sm font-medium text-red-700 bg-red-50 border border-red-200 px-4 py-2.5 rounded-sm"
                  >
                    {loadError}
                  </p>
                )}

                {loading ? (
                  <div className="py-12 flex justify-center">
                    <Loader2 className="w-6 h-6 animate-spin text-amber-dark" />
                  </div>
                ) : visible.length === 0 ? (
                  <div className="bg-surface border border-border rounded-sm p-8 text-center text-muted-foreground text-sm">
                    No bookings in this category.
                  </div>
                ) : (
                  <div className="space-y-4">
                    {visible.map((b) => (
                      <div
                        key={b.id}
                        className="bg-surface border border-border rounded-sm p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-5"
                      >
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center gap-2.5 text-xs">
                            <span className="font-mono font-semibold text-charcoal tabular-nums">
                              {b.reference}
                            </span>
                            <span aria-hidden="true">·</span>
                            {b.status === 'pending' && (
                              <span className="inline-flex items-center gap-1 font-semibold text-amber-dark">
                                <Clock className="w-3.5 h-3.5" /> Pending
                              </span>
                            )}
                            {b.status === 'confirmed' && (
                              <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                                <CheckCircle2 className="w-3.5 h-3.5" /> Confirmed
                              </span>
                            )}
                            {b.status === 'cancelled' && (
                              <span className="inline-flex items-center gap-1 font-semibold text-muted-foreground">
                                <XCircle className="w-3.5 h-3.5" /> Cancelled
                              </span>
                            )}
                          </div>

                          <h2 className="font-display text-xl font-bold text-charcoal">
                            {b.name} — {b.service}
                          </h2>

                          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-charcoal/85">
                            <span className="inline-flex items-center gap-1.5">
                              <Calendar className="w-4 h-4 text-amber-dark" />
                              {formatReadableDate(b.date)} ·{' '}
                              <span className="font-mono tabular-nums">
                                {formatBookingTimeRange(b.time, b.durationHours, b.endTime)}
                              </span>
                            </span>
                            {b.status !== 'cancelled' && (
                              <span className="text-xs text-muted-foreground font-mono tabular-nums inline-flex items-center">
                                {(() => {
                                  const buf = computeTravelBufferRange(
                                    b.time,
                                    b.durationHours,
                                    b.endTime
                                  );
                                  return `${TRAVEL_BUFFER_MINUTES}m travel buffer: ${buf.bufferStart}–${buf.bufferEnd}`;
                                })()}
                              </span>
                            )}
                            <a
                              href={`tel:${b.phone}`}
                              className="inline-flex items-center gap-1.5 hover:text-amber-dark tabular-nums"
                            >
                              <Phone className="w-4 h-4 text-amber-dark" />
                              {b.phone}
                            </a>
                            <a
                              href={`mailto:${b.email}`}
                              className="inline-flex items-center gap-1.5 hover:text-amber-dark"
                            >
                              <Mail className="w-4 h-4 text-amber-dark" />
                              {b.email}
                            </a>
                            <span className="inline-flex items-center gap-1.5">
                              <MapPin className="w-4 h-4 text-amber-dark" />
                              {[b.address1, b.city, b.postcode].filter(Boolean).join(', ')}
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                          <a
                            href={buildBusinessWhatsAppBookingUrl(b, {
                              heading:
                                b.status === 'confirmed'
                                  ? 'Confirmed Booking'
                                  : b.status === 'cancelled'
                                    ? 'Cancelled Booking'
                                    : 'Booking Details',
                            })}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#1D8A48] hover:bg-[#17723B] text-white rounded-sm"
                          >
                            <MessageCircle className="w-3.5 h-3.5" />
                            <span>WhatsApp</span>
                          </a>

                          <a
                            href={buildStudentEmailBookingUrl(b, {
                              heading:
                                b.status === 'confirmed'
                                  ? 'Confirmed Booking'
                                  : b.status === 'cancelled'
                                    ? 'Cancelled Booking'
                                    : 'Booking Details',
                            })}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold border border-border hover:border-charcoal text-charcoal rounded-sm"
                          >
                            <Mail className="w-3.5 h-3.5" />
                            <span>Email</span>
                          </a>

                          {b.status === 'pending' && (
                            <button
                              type="button"
                              disabled={busyId === b.id}
                              onClick={() => void handleStatusChange(b, 'confirmed')}
                              className="px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-sm cursor-pointer disabled:opacity-60"
                            >
                              Confirm
                            </button>
                          )}

                          {b.status !== 'cancelled' && (
                            <button
                              type="button"
                              disabled={busyId === b.id}
                              onClick={() => void handleStatusChange(b, 'cancelled')}
                              className="px-4 py-2 text-xs font-semibold border border-red-300 text-red-700 hover:bg-red-50 rounded-sm cursor-pointer disabled:opacity-60"
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                    ))}

                    {bookings.length >= pageSize && (
                      <div className="pt-2 flex justify-center">
                        <button
                          type="button"
                          onClick={() => setPageSize((prev) => prev + 100)}
                          className="px-5 py-2.5 text-sm font-medium border border-border bg-surface hover:border-charcoal text-charcoal rounded-sm cursor-pointer transition-colors"
                        >
                          Load older bookings (showing newest {bookings.length})
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
};
