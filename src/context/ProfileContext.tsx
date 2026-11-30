import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { MediaItem, StreamingPlatform, UserProfile, WatchHistoryEntry } from '../types';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { useAuth } from './AuthContext';
import { getMediaCanonicalKeys } from '../services/videoProviderService';

export interface WatchProgressUpdateOptions {
  media?: MediaItem;
  currentTimeSeconds?: number;
  durationSeconds?: number;
  season?: number;
  episode?: number;
  flush?: boolean;
}

interface ProfileContextType {
  currentProfile: UserProfile;
  profiles: UserProfile[];
  isCloudSynced: boolean;
  isLoadingProfiles: boolean;
  switchProfile: (profileId: string) => Promise<void>;
  createProfile: (
    profile: Omit<UserProfile, 'id' | 'watchlist' | 'liked' | 'disliked' | 'watchHistory'>
  ) => Promise<void>;
  updateProfileDetails: (
    profileId: string,
    updates: Partial<Pick<UserProfile, 'name' | 'avatar' | 'avatarColor' | 'isKids' | 'favoriteGenres' | 'preferredPlatforms'>>
  ) => Promise<void>;
  deleteProfile: (profileId: string) => Promise<void>;
  toggleWatchlist: (mediaId: string) => Promise<void>;
  isInWatchlist: (mediaId: string) => boolean;
  rateMedia: (mediaId: string, rating: 'like' | 'dislike' | 'neutral') => Promise<void>;
  getMediaRating: (mediaId: string) => 'like' | 'dislike' | 'neutral';
  updateWatchProgress: (
    mediaOrId: MediaItem | string,
    progressPercentage: number,
    seasonOrOpts?: number | WatchProgressUpdateOptions,
    episode?: number
  ) => Promise<void>;
  getWatchProgressForMedia: (
    media: Pick<MediaItem, 'id' | 'type' | 'tmdbId' | 'imdbId'>,
    season?: number,
    episode?: number
  ) => WatchHistoryEntry | undefined;
  activeMood: string | undefined;
  setActiveMood: (mood: string | undefined) => void;
}

const DEFAULT_GUEST_PROFILES: UserProfile[] = [
  {
    id: 'profile-guest',
    name: 'Guest',
    avatar: 'G',
    avatarColor: 'from-amber-500 to-rose-600',
    isKids: false,
    favoriteGenres: ['Sci-Fi', 'Action', 'Thriller', 'Drama'],
    preferredPlatforms: ['Netflix', 'Max', 'Apple TV+'],
    watchlist: [],
    liked: [],
    disliked: [],
    watchHistory: [],
  },
];

const PROFILES_STORAGE_KEY = 'mullahmax_profiles_v1';
const CURRENT_PROFILE_KEY = 'mullahmax_active_profile_id_v1';

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

function sanitizeProfileId(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return cleaned && VALID_ID_REGEX.test(cleaned) ? cleaned : `profile_${Date.now()}`;
}

function sanitizeStringArray(arr: string[] | undefined, maxItems: number): string[] {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().slice(0, 128))
    .slice(0, maxItems);
}

function sanitizeSafeMediaUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 400) return undefined;
  if (trimmed.startsWith('/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString().slice(0, 400);
    }
  } catch {}
  return undefined;
}

export function doesWatchHistoryMatchMedia(
  entry: WatchHistoryEntry,
  media: Pick<MediaItem, 'id' | 'type' | 'tmdbId' | 'imdbId'>
): boolean {
  const keys = getMediaCanonicalKeys(media);
  if (keys.includes(entry.mediaId)) return true;
  if (media.tmdbId && entry.tmdbId && media.tmdbId === entry.tmdbId) {
    if (!entry.type || entry.type === media.type) return true;
  }
  if (media.imdbId && entry.imdbId && media.imdbId === entry.imdbId) return true;
  return false;
}

function sanitizeWatchHistory(
  history: UserProfile['watchHistory'] | undefined
): UserProfile['watchHistory'] {
  if (!Array.isArray(history)) return [];
  return history
    .filter((entry) => entry && typeof entry.mediaId === 'string' && entry.mediaId.trim().length > 0)
    .slice(0, 200)
    .map((entry) => {
      const cleaned: WatchHistoryEntry = {
        mediaId: String(entry.mediaId).slice(0, 128),
        watchedAt: Number.isFinite(entry.watchedAt) ? entry.watchedAt : Date.now(),
        progressPercentage: Math.max(0, Math.min(100, Math.round(Number(entry.progressPercentage) || 0))),
      };
      if (typeof entry.currentTimeSeconds === 'number' && Number.isFinite(entry.currentTimeSeconds) && entry.currentTimeSeconds >= 0) {
        cleaned.currentTimeSeconds = Math.min(86400, Math.floor(entry.currentTimeSeconds));
      }
      if (typeof entry.durationSeconds === 'number' && Number.isFinite(entry.durationSeconds) && entry.durationSeconds > 0) {
        cleaned.durationSeconds = Math.min(86400, Math.floor(entry.durationSeconds));
      }
      if (typeof entry.season === 'number' && Number.isFinite(entry.season)) {
        cleaned.season = Math.max(1, Math.floor(entry.season));
      }
      if (typeof entry.episode === 'number' && Number.isFinite(entry.episode)) {
        cleaned.episode = Math.max(1, Math.floor(entry.episode));
      }
      if (typeof entry.tmdbId === 'number' && Number.isFinite(entry.tmdbId) && entry.tmdbId > 0) {
        cleaned.tmdbId = Math.floor(entry.tmdbId);
      }
      if (typeof entry.imdbId === 'string' && entry.imdbId.trim()) {
        cleaned.imdbId = entry.imdbId.trim().slice(0, 32);
      }
      if (typeof entry.title === 'string' && entry.title.trim()) {
        cleaned.title = entry.title.trim().slice(0, 150);
      }
      if (entry.type === 'movie' || entry.type === 'series') {
        cleaned.type = entry.type;
      }
      const cleanPoster = sanitizeSafeMediaUrl(entry.posterUrl);
      if (cleanPoster) cleaned.posterUrl = cleanPoster;
      const cleanBackdrop = sanitizeSafeMediaUrl(entry.backdropUrl);
      if (cleanBackdrop) cleaned.backdropUrl = cleanBackdrop;
      if (typeof entry.year === 'number' && Number.isFinite(entry.year) && entry.year > 1800) {
        cleaned.year = Math.floor(entry.year);
      }
      return cleaned;
    });
}

const ProfileContext = createContext<ProfileContextType | undefined>(undefined);

export const ProfileProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, isAuthReady } = useAuth();
  const canUseCloud = Boolean(isAuthReady && user);

  const [guestProfiles, setGuestProfiles] = useState<UserProfile[]>(() => {
    try {
      const stored = localStorage.getItem(PROFILES_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return DEFAULT_GUEST_PROFILES;
  });

  const [guestProfileId, setGuestProfileId] = useState<string>(() => {
    try {
      const storedId = localStorage.getItem(CURRENT_PROFILE_KEY);
      if (storedId) return storedId;
    } catch {}
    return DEFAULT_GUEST_PROFILES[0].id;
  });

  const [cloudProfiles, setCloudProfiles] = useState<UserProfile[]>([]);
  const [cloudActiveProfileId, setCloudActiveProfileId] = useState<string>('');
  const [isLoadingProfiles, setIsLoadingProfiles] = useState<boolean>(false);
  const [activeMood, setActiveMood] = useState<string | undefined>(undefined);

  const bootstrappingUidRef = useRef<string | null>(null);
  const lastCloudSyncAtRef = useRef<number>(0);
  const latestWatchHistoryMapRef = useRef<Record<string, WatchHistoryEntry[]>>({});

  // Sync guest profiles to localStorage when not using cloud
  useEffect(() => {
    try {
      localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(guestProfiles));
    } catch {}
  }, [guestProfiles]);

  useEffect(() => {
    try {
      localStorage.setItem(CURRENT_PROFILE_KEY, guestProfileId);
    } catch {}
  }, [guestProfileId]);

  // Real-time Firestore listener for authenticated verified account + multiple profiles
  useEffect(() => {
    if (!canUseCloud || !user) {
      setCloudProfiles([]);
      setCloudActiveProfileId('');
      setIsLoadingProfiles(false);
      bootstrappingUidRef.current = null;
      return;
    }

    const uid = user.uid;
    setIsLoadingProfiles(true);

    let accountExists: boolean | null = null;
    let profilesSnapshotSeen = false;
    let latestProfiles: UserProfile[] = [];

    const maybeBootstrapAccount = async () => {
      if (accountExists === null || !profilesSnapshotSeen) return;
      if (accountExists && latestProfiles.length > 0) return;
      if (bootstrappingUidRef.current === uid) return;
      bootstrappingUidRef.current = uid;

      const defaultName = (user.displayName || user.email?.split('@')[0] || 'Viewer')
        .trim()
        .slice(0, 50) || 'Viewer';
      const defaultAvatar = defaultName.charAt(0).toUpperCase() || 'V';
      const firstProfileId = sanitizeProfileId(`profile_${uid.slice(0, 8)}_main`);

      try {
        const batch = writeBatch(db);
        if (!accountExists) {
          batch.set(doc(db, 'users', uid), {
            uid,
            email: (user.email || `${uid}@mullahmax.local`).slice(0, 200),
            displayName: (user.displayName || defaultName).slice(0, 100),
            activeProfileId: firstProfileId,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        if (latestProfiles.length === 0) {
          batch.set(doc(db, 'users', uid, 'profiles', firstProfileId), {
            id: firstProfileId,
            ownerId: uid,
            name: defaultName,
            avatar: defaultAvatar.slice(0, 8),
            avatarColor: 'from-amber-500 to-rose-600',
            isKids: false,
            favoriteGenres: ['Action', 'Sci-Fi', 'Drama', 'Thriller'],
            preferredPlatforms: ['Netflix', 'Max', 'Apple TV+'],
            watchlist: [],
            liked: [],
            disliked: [],
            watchHistory: [],
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      } catch (err) {
        bootstrappingUidRef.current = null;
        handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
      }
    };

    const unsubAccount = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        accountExists = snap.exists();
        if (snap.exists()) {
          const data = snap.data() as { activeProfileId?: string };
          if (typeof data.activeProfileId === 'string') {
            setCloudActiveProfileId(data.activeProfileId);
          }
        }
        void maybeBootstrapAccount();
      },
      (err) => {
        handleFirestoreError(err, OperationType.GET, `users/${uid}`);
      }
    );

    const profilesQuery = query(
      collection(db, 'users', uid, 'profiles'),
      where('ownerId', '==', uid)
    );

    const unsubProfiles = onSnapshot(
      profilesQuery,
      (snap) => {
        profilesSnapshotSeen = true;
        const nextProfiles: UserProfile[] = snap.docs.map((d) => {
          const raw = d.data() as Partial<UserProfile>;
          return {
            id: raw.id || d.id,
            name: (raw.name || 'Viewer').slice(0, 50),
            avatar: (raw.avatar || 'V').slice(0, 8),
            avatarColor: raw.avatarColor || 'from-amber-500 to-rose-600',
            isKids: Boolean(raw.isKids),
            favoriteGenres: Array.isArray(raw.favoriteGenres) ? raw.favoriteGenres : [],
            preferredPlatforms: Array.isArray(raw.preferredPlatforms)
              ? (raw.preferredPlatforms as StreamingPlatform[])
              : [],
            watchlist: Array.isArray(raw.watchlist) ? raw.watchlist : [],
            liked: Array.isArray(raw.liked) ? raw.liked : [],
            disliked: Array.isArray(raw.disliked) ? raw.disliked : [],
            watchHistory: Array.isArray(raw.watchHistory) ? raw.watchHistory : [],
          };
        });
        latestProfiles = nextProfiles;
        for (const p of nextProfiles) {
          latestWatchHistoryMapRef.current[p.id] = p.watchHistory;
        }
        setCloudProfiles(nextProfiles);
        setIsLoadingProfiles(false);
        void maybeBootstrapAccount();
      },
      (err) => {
        setIsLoadingProfiles(false);
        handleFirestoreError(err, OperationType.LIST, `users/${uid}/profiles`);
      }
    );

    return () => {
      unsubAccount();
      unsubProfiles();
    };
  }, [canUseCloud, user]);

  const profiles =
    canUseCloud && cloudProfiles.length > 0
      ? cloudProfiles
      : canUseCloud
        ? guestProfiles
        : guestProfiles;

  const activeId =
    canUseCloud && cloudProfiles.length > 0
      ? cloudActiveProfileId
      : guestProfileId;

  const currentProfile = profiles.find((p) => p.id === activeId) || profiles[0];

  const switchProfile = async (profileId: string) => {
    if (!profiles.some((p) => p.id === profileId)) return;
    if (canUseCloud && user) {
      if (cloudProfiles.length === 0) return;
      setCloudActiveProfileId(profileId);
      const path = `users/${user.uid}`;
      try {
        await updateDoc(doc(db, 'users', user.uid), {
          activeProfileId: sanitizeProfileId(profileId),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
      return;
    }
    setGuestProfileId(profileId);
  };

  const createProfile = async (
    data: Omit<UserProfile, 'id' | 'watchlist' | 'liked' | 'disliked' | 'watchHistory'>
  ) => {
    const cleanName = data.name.trim().slice(0, 50) || 'Viewer';
    const cleanAvatar = (data.avatar || cleanName.charAt(0).toUpperCase() || 'V').slice(0, 8);
    const cleanColor = (data.avatarColor || 'from-amber-500 to-rose-600').slice(0, 80);
    const cleanGenres = sanitizeStringArray(data.favoriteGenres, 20);
    const cleanPlatforms = sanitizeStringArray(data.preferredPlatforms, 15) as StreamingPlatform[];
    const newId = sanitizeProfileId(`profile_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);

    if (canUseCloud && user) {
      const profilePath = `users/${user.uid}/profiles/${newId}`;
      try {
        const batch = writeBatch(db);
        batch.set(doc(db, 'users', user.uid, 'profiles', newId), {
          id: newId,
          ownerId: user.uid,
          name: cleanName,
          avatar: cleanAvatar,
          avatarColor: cleanColor,
          isKids: Boolean(data.isKids),
          favoriteGenres: cleanGenres,
          preferredPlatforms: cleanPlatforms,
          watchlist: [],
          liked: [],
          disliked: [],
          watchHistory: [],
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.update(doc(db, 'users', user.uid), {
          activeProfileId: newId,
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
        setCloudActiveProfileId(newId);
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, profilePath);
      }
      return;
    }

    const newProfile: UserProfile = {
      id: newId,
      name: cleanName,
      avatar: cleanAvatar,
      avatarColor: cleanColor,
      isKids: Boolean(data.isKids),
      favoriteGenres: cleanGenres,
      preferredPlatforms: cleanPlatforms,
      watchlist: [],
      liked: [],
      disliked: [],
      watchHistory: [],
    };
    setGuestProfiles((prev) => [...prev, newProfile]);
    setGuestProfileId(newId);
  };

  const updateProfileDetails = async (
    profileId: string,
    updates: Partial<Pick<UserProfile, 'name' | 'avatar' | 'avatarColor' | 'isKids' | 'favoriteGenres' | 'preferredPlatforms'>>
  ) => {
    const cleanName = updates.name?.trim().slice(0, 50);
    const cleanAvatar = updates.avatar?.trim().slice(0, 8);
    const cleanColor = updates.avatarColor?.trim().slice(0, 80);
    const cleanGenres = updates.favoriteGenres
      ? sanitizeStringArray(updates.favoriteGenres, 20)
      : undefined;
    const cleanPlatforms = updates.preferredPlatforms
      ? (sanitizeStringArray(updates.preferredPlatforms, 15) as StreamingPlatform[])
      : undefined;

    if (canUseCloud && user) {
      const targetPath = `users/${user.uid}/profiles/${profileId}`;
      const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (cleanName) payload.name = cleanName;
      if (cleanAvatar) payload.avatar = cleanAvatar;
      if (cleanColor) payload.avatarColor = cleanColor;
      if (typeof updates.isKids === 'boolean') payload.isKids = updates.isKids;
      if (cleanGenres) payload.favoriteGenres = cleanGenres;
      if (cleanPlatforms) payload.preferredPlatforms = cleanPlatforms;

      try {
        await updateDoc(doc(db, 'users', user.uid, 'profiles', profileId), payload);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, targetPath);
      }
      return;
    }

    setGuestProfiles((prev) =>
      prev.map((p) =>
        p.id === profileId
          ? {
              ...p,
              ...(cleanName ? { name: cleanName } : {}),
              ...(cleanAvatar ? { avatar: cleanAvatar } : {}),
              ...(cleanColor ? { avatarColor: cleanColor } : {}),
              ...(typeof updates.isKids === 'boolean' ? { isKids: updates.isKids } : {}),
              ...(cleanGenres ? { favoriteGenres: cleanGenres } : {}),
              ...(cleanPlatforms ? { preferredPlatforms: cleanPlatforms } : {}),
            }
          : p
      )
    );
  };

  const deleteProfile = async (profileId: string) => {
    if (profiles.length <= 1) return;
    const remaining = profiles.filter((p) => p.id !== profileId);
    const nextActiveId = activeId === profileId ? remaining[0].id : activeId;

    if (canUseCloud && user) {
      const targetPath = `users/${user.uid}/profiles/${profileId}`;
      try {
        const batch = writeBatch(db);
        batch.delete(doc(db, 'users', user.uid, 'profiles', profileId));
        if (activeId === profileId) {
          batch.update(doc(db, 'users', user.uid), {
            activeProfileId: nextActiveId,
            updatedAt: serverTimestamp(),
          });
          setCloudActiveProfileId(nextActiveId);
        }
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, targetPath);
      }
      return;
    }

    setGuestProfiles(remaining);
    if (guestProfileId === profileId) {
      setGuestProfileId(nextActiveId);
    }
  };

  const toggleWatchlist = async (mediaId: string) => {
    const cleanId = String(mediaId).slice(0, 128);
    const exists = currentProfile.watchlist.includes(cleanId);
    const nextWatchlist = sanitizeStringArray(
      exists
        ? currentProfile.watchlist.filter((id) => id !== cleanId)
        : [cleanId, ...currentProfile.watchlist],
      500
    );

    if (canUseCloud && user) {
      if (cloudProfiles.length === 0) return;
      const targetPath = `users/${user.uid}/profiles/${currentProfile.id}`;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'profiles', currentProfile.id), {
          watchlist: nextWatchlist,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, targetPath);
      }
      return;
    }

    setGuestProfiles((prev) =>
      prev.map((p) => (p.id === currentProfile.id ? { ...p, watchlist: nextWatchlist } : p))
    );
  };

  const isInWatchlist = (mediaId: string) => {
    return currentProfile.watchlist.includes(mediaId);
  };

  const rateMedia = async (mediaId: string, rating: 'like' | 'dislike' | 'neutral') => {
    const cleanId = String(mediaId).slice(0, 128);
    const liked = currentProfile.liked.filter((id) => id !== cleanId);
    const disliked = currentProfile.disliked.filter((id) => id !== cleanId);
    if (rating === 'like') liked.unshift(cleanId);
    if (rating === 'dislike') disliked.unshift(cleanId);

    const boundedLiked = sanitizeStringArray(liked, 500);
    const boundedDisliked = sanitizeStringArray(disliked, 500);

    if (canUseCloud && user) {
      if (cloudProfiles.length === 0) return;
      const targetPath = `users/${user.uid}/profiles/${currentProfile.id}`;
      try {
        await updateDoc(doc(db, 'users', user.uid, 'profiles', currentProfile.id), {
          liked: boundedLiked,
          disliked: boundedDisliked,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, targetPath);
      }
      return;
    }

    setGuestProfiles((prev) =>
      prev.map((p) =>
        p.id === currentProfile.id
          ? { ...p, liked: boundedLiked, disliked: boundedDisliked }
          : p
      )
    );
  };

  const getMediaRating = (mediaId: string): 'like' | 'dislike' | 'neutral' => {
    if (currentProfile.liked.includes(mediaId)) return 'like';
    if (currentProfile.disliked.includes(mediaId)) return 'dislike';
    return 'neutral';
  };

  const getWatchProgressForMedia = useCallback(
    (
      media: Pick<MediaItem, 'id' | 'type' | 'tmdbId' | 'imdbId'>,
      season?: number,
      episode?: number
    ): WatchHistoryEntry | undefined => {
      const match = currentProfile.watchHistory.find((entry) =>
        doesWatchHistoryMatchMedia(entry, media)
      );
      if (!match) return undefined;
      if (
        media.type === 'series' &&
        typeof season === 'number' &&
        typeof episode === 'number' &&
        ((match.season || 1) !== season || (match.episode || 1) !== episode)
      ) {
        return undefined;
      }
      return match;
    },
    [currentProfile.watchHistory]
  );

  const updateWatchProgress = async (
    mediaOrId: MediaItem | string,
    progressPercentage: number,
    seasonOrOpts?: number | WatchProgressUpdateOptions,
    episodeArg?: number
  ) => {
    const opts: WatchProgressUpdateOptions =
      typeof seasonOrOpts === 'object' && seasonOrOpts !== null
        ? seasonOrOpts
        : { season: seasonOrOpts, episode: episodeArg };

    const mediaObj = typeof mediaOrId === 'string' ? opts.media : mediaOrId;
    const rawId = typeof mediaOrId === 'string' ? mediaOrId : mediaOrId.id;
    const cleanId = String(rawId).slice(0, 128);
    const season = opts.season;
    const episode = opts.episode;
    const now = Date.now();

    const activeProfileId = currentProfile.id;
    const baseHistory =
      latestWatchHistoryMapRef.current[activeProfileId] ?? currentProfile.watchHistory;

    const existingMatch = mediaObj
      ? baseHistory.find((h) => doesWatchHistoryMatchMedia(h, mediaObj))
      : baseHistory.find((h) => h.mediaId === cleanId);

    const remainingHistory = mediaObj
      ? baseHistory.filter((h) => !doesWatchHistoryMatchMedia(h, mediaObj))
      : baseHistory.filter((h) => h.mediaId !== cleanId);

    const newEntry: WatchHistoryEntry = {
      mediaId: cleanId,
      watchedAt: now,
      progressPercentage,
      currentTimeSeconds:
        typeof opts.currentTimeSeconds === 'number'
          ? opts.currentTimeSeconds
          : existingMatch?.currentTimeSeconds,
      durationSeconds:
        typeof opts.durationSeconds === 'number'
          ? opts.durationSeconds
          : existingMatch?.durationSeconds,
      season: typeof season === 'number' ? season : existingMatch?.season,
      episode: typeof episode === 'number' ? episode : existingMatch?.episode,
      tmdbId: mediaObj?.tmdbId ?? existingMatch?.tmdbId,
      imdbId: mediaObj?.imdbId ?? existingMatch?.imdbId,
      title: mediaObj?.title ?? existingMatch?.title,
      type: mediaObj?.type ?? existingMatch?.type,
      posterUrl: mediaObj?.posterUrl ?? existingMatch?.posterUrl,
      backdropUrl: mediaObj?.backdropUrl ?? existingMatch?.backdropUrl,
      year: mediaObj?.year ?? existingMatch?.year,
    };

    const boundedHistory = sanitizeWatchHistory([newEntry, ...remainingHistory]);
    latestWatchHistoryMapRef.current[activeProfileId] = boundedHistory;

    if (canUseCloud && user) {
      if (cloudProfiles.length === 0) return;
      // Optimistically reflect progress immediately in client state so UI reacts instantaneously
      setCloudProfiles((prev) =>
        prev.map((p) => (p.id === activeProfileId ? { ...p, watchHistory: boundedHistory } : p))
      );

      const shouldSyncCloud =
        Boolean(opts.flush) ||
        progressPercentage >= 98 ||
        progressPercentage <= 0 ||
        now - lastCloudSyncAtRef.current >= 12000;

      if (!shouldSyncCloud) {
        return;
      }

      lastCloudSyncAtRef.current = now;
      const targetPath = `users/${user.uid}/profiles/${activeProfileId}`;
      try {
        await setDoc(
          doc(db, 'users', user.uid, 'profiles', activeProfileId),
          {
            watchHistory: boundedHistory,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, targetPath);
      }
      return;
    }

    setGuestProfiles((prev) =>
      prev.map((p) => (p.id === activeProfileId ? { ...p, watchHistory: boundedHistory } : p))
    );
  };

  return (
    <ProfileContext.Provider
      value={{
        currentProfile,
        profiles,
        isCloudSynced: canUseCloud && cloudProfiles.length > 0,
        isLoadingProfiles,
        switchProfile,
        createProfile,
        updateProfileDetails,
        deleteProfile,
        toggleWatchlist,
        isInWatchlist,
        rateMedia,
        getMediaRating,
        updateWatchProgress,
        getWatchProgressForMedia,
        activeMood,
        setActiveMood,
      }}
    >
      {children}
    </ProfileContext.Provider>
  );
};

export const useProfile = () => {
  const context = useContext(ProfileContext);
  if (!context) {
    throw new Error('useProfile must be used within a ProfileProvider');
  }
  return context;
};
