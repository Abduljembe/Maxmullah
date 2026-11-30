import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DownloadQuality, DownloadedItem, Episode, MediaItem } from '../types';
import {
  buildDownloadStreamUrl,
  buildSafeMp4Filename,
  checkDownloadableStream,
  downloadVideoFile,
  exportBlobToDevice,
  isDirectStreamUrl,
} from '../utils/fileDownloader';
import { fetchLiveServerSources } from '../services/videoProviderService';
import {
  clearAllOfflineVideoBlobs,
  deleteOfflineVideoBlob,
  getBrowserStorageEstimate,
  getOfflineVideoBlob,
  saveOfflineVideoBlob,
} from '../utils/offlineStorage';

export interface StartDownloadOptions {
  referer?: string;
  saveToDevice?: boolean;
}

export interface StartDownloadResponse {
  ok: boolean;
  error?: string;
  downloadId?: string;
}

interface DownloadJobConfig {
  media: MediaItem;
  quality: DownloadQuality;
  seasonNumber?: number;
  episodeNumber?: number;
  audioTrack: string;
  subtitleTrack: string;
  customVideoUrl?: string;
  referer?: string;
  saveToDevice?: boolean;
}

interface OfflineContextType {
  downloads: DownloadedItem[];
  isOffline: boolean;
  isSimulatedOffline: boolean;
  toggleSimulatedOffline: () => void;
  startDownload: (
    media: MediaItem,
    quality?: DownloadQuality,
    seasonNumber?: number,
    episodeNumber?: number,
    audioTrack?: string,
    subtitleTrack?: string,
    customVideoUrl?: string,
    options?: StartDownloadOptions
  ) => Promise<StartDownloadResponse>;
  startBatchDownload: (
    media: MediaItem,
    episodes: Episode[],
    seasonNumber: number,
    quality?: DownloadQuality,
    audioTrack?: string,
    subtitleTrack?: string
  ) => Promise<void>;
  pauseDownload: (downloadId: string) => void;
  resumeDownload: (downloadId: string) => void;
  removeDownload: (downloadId: string) => void;
  clearAllDownloads: () => void;
  isMediaDownloaded: (
    mediaId: string,
    seasonNumber?: number,
    episodeNumber?: number
  ) => boolean;
  getDownloadedMedia: (
    mediaId: string,
    seasonNumber?: number,
    episodeNumber?: number
  ) => DownloadedItem | undefined;
  getOfflinePlaybackUrl: (downloadId: string) => Promise<string | null>;
  exportDownloadToDevice: (
    downloadId: string
  ) => Promise<{ ok: boolean; error?: string }>;
  storageStats: {
    totalDeviceMb: number;
    usedByMullahMaxMb: number;
    usedBySystemMb: number;
    freeSpaceMb: number;
  };
}

const OfflineContext = createContext<OfflineContextType | undefined>(undefined);

const STORAGE_KEY = 'mullahmax_offline_downloads_v6';
const SIMULATED_OFFLINE_KEY = 'mullahmax_simulated_offline';
const LEGACY_KEYS_TO_REMOVE = [
  'mullahmax_offline_downloads_v5',
  'mullahmax_offline_downloads_v4',
  'mullahmax_offline_downloads_v3',
  'mullahmax_offline_downloads_v2',
  'mullahmax_offline_downloads_v1',
];

function cleanMediaVideoUrl(url?: string): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!isDirectStreamUrl(trimmed)) return '';
  return trimmed;
}

function makeDownloadId(
  mediaId: string,
  quality: DownloadQuality,
  seasonNumber?: number,
  episodeNumber?: number
): string {
  return `dl-${mediaId}${
    seasonNumber ? `-s${seasonNumber}-e${episodeNumber || 1}` : ''
  }-${quality}`;
}

function makeDownloadFilename(item: Pick<
  DownloadedItem,
  'title' | 'type' | 'seasonNumber' | 'episodeNumber' | 'quality'
>): string {
  if (item.type === 'series') {
    const s = String(item.seasonNumber || 1).padStart(2, '0');
    const e = String(item.episodeNumber || 1).padStart(2, '0');
    return buildSafeMp4Filename(`${item.title}.S${s}E${e}.${item.quality}.mp4`);
  }
  return buildSafeMp4Filename(`${item.title}.${item.quality}.mp4`);
}

export const OfflineProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [downloads, setDownloads] = useState<DownloadedItem[]>(() => {
    try {
      for (const oldKey of LEGACY_KEYS_TO_REMOVE) {
        localStorage.removeItem(oldKey);
      }
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as DownloadedItem[];
        if (Array.isArray(parsed)) {
          return parsed
            .filter((item) => item && typeof item.id === 'string' && typeof item.title === 'string')
            .map((item) => ({
              ...item,
              videoUrl: cleanMediaVideoUrl(item.videoUrl),
              // If the browser closed mid-download, resume manually instead of hanging in downloading
              status: item.status === 'downloading' ? 'paused' : item.status,
            }));
        }
      }
    } catch (e) {
      console.warn('Failed to parse saved offline downloads', e);
    }
    return [];
  });

  const [realIsOnline, setRealIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  const [isSimulatedOffline, setIsSimulatedOffline] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIMULATED_OFFLINE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const [storageEstimate, setStorageEstimate] = useState<{
    quotaMb: number;
    usageMb: number;
    freeMb: number;
  }>({
    quotaMb: 4096,
    usageMb: 0,
    freeMb: 4096,
  });

  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pausedIdsRef = useRef<Set<string>>(new Set());
  const cancelledIdsRef = useRef<Set<string>>(new Set());
  const jobConfigsRef = useRef<Map<string, DownloadJobConfig>>(new Map());
  const objectUrlCacheRef = useRef<Map<string, string>>(new Map());

  // Verify persisted local blobs actually exist in IndexedDB on startup
  useEffect(() => {
    let active = true;
    const verifyBlobs = async () => {
      const completed = downloads.filter((d) => d.status === 'completed');
      if (completed.length === 0) return;

      const checks = await Promise.all(
        completed.map(async (item) => {
          const blob = await getOfflineVideoBlob(item.id);
          return { id: item.id, hasBlob: Boolean(blob && blob.size > 0) };
        })
      );
      if (!active) return;

      const missingIds = new Set(checks.filter((c) => !c.hasBlob).map((c) => c.id));
      if (missingIds.size > 0) {
        setDownloads((prev) => prev.filter((d) => !missingIds.has(d.id)));
      }
    };
    void verifyBlobs();
    return () => {
      active = false;
    };
    // Only verify once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Track browser online/offline events
  useEffect(() => {
    const handleOnline = () => setRealIsOnline(true);
    const handleOffline = () => setRealIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Persist download metadata cleanly to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(downloads));
    } catch (e) {
      console.warn('Failed to save downloads to localStorage', e);
    }
    void getBrowserStorageEstimate().then((est) => setStorageEstimate(est));
  }, [downloads]);

  // Revoke cached blob object URLs on unmount
  useEffect(() => {
    const cache = objectUrlCacheRef.current;
    const controllers = abortControllersRef.current;
    return () => {
      controllers.forEach((ctrl) => ctrl.abort());
      controllers.clear();
      cache.forEach((url) => URL.revokeObjectURL(url));
      cache.clear();
    };
  }, []);

  const toggleSimulatedOffline = () => {
    setIsSimulatedOffline((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIMULATED_OFFLINE_KEY, String(next));
      } catch {}
      return next;
    });
  };

  const isOffline = !realIsOnline || isSimulatedOffline;

  const resolveCandidatesForMedia = useCallback(
    async (
      media: MediaItem,
      seasonNumber?: number,
      episodeNumber?: number,
      customVideoUrl?: string,
      customReferer?: string
    ): Promise<Array<{ url: string; referer?: string }>> => {
      const list: Array<{ url: string; referer?: string }> = [];
      const seen = new Set<string>();
      const push = (url?: string, referer?: string) => {
        const clean = cleanMediaVideoUrl(url);
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        list.push({ url: clean, referer });
      };

      if (customVideoUrl) {
        push(customVideoUrl, customReferer);
      }

      if (seasonNumber && episodeNumber && media.seasons) {
        const s = media.seasons.find((sn) => sn.seasonNumber === seasonNumber);
        const ep = s?.episodes.find((e) => e.episodeNumber === episodeNumber);
        if (ep?.videoUrl) push(ep.videoUrl, customReferer);
      }
      if (media.videoPreviewUrl) {
        push(media.videoPreviewUrl, customReferer);
      }

      try {
        const live = await fetchLiveServerSources(
          media,
          seasonNumber || 1,
          episodeNumber || 1,
          { fast: false }
        );
        if (live.directStreamUrl) {
          push(live.directStreamUrl, live.directStreamReferer);
        }
        if (Array.isArray(live.directStreamFallbacks)) {
          for (const fb of live.directStreamFallbacks) {
            push(fb.url, fb.referer);
          }
        }
      } catch {}

      return list;
    },
    []
  );

  const runRealDownloadPipeline = useCallback(
    async (
      downloadId: string,
      config: DownloadJobConfig,
      options?: {
        initialEstimatedSizeMb?: number;
        createQueueItemOnStart?: boolean;
        awaitCompletion?: boolean;
      }
    ): Promise<StartDownloadResponse> => {
      const {
        media,
        quality,
        seasonNumber,
        episodeNumber,
        audioTrack,
        subtitleTrack,
        customVideoUrl,
        referer,
        saveToDevice,
      } = config;

      pausedIdsRef.current.delete(downloadId);
      cancelledIdsRef.current.delete(downloadId);

      // Abort any pre-existing controller for the same downloadId
      const existingCtrl = abortControllersRef.current.get(downloadId);
      if (existingCtrl) {
        existingCtrl.abort();
      }
      const abortCtrl = new AbortController();
      abortControllersRef.current.set(downloadId, abortCtrl);

      const s =
        seasonNumber && media.seasons
          ? media.seasons.find((sn) => sn.seasonNumber === seasonNumber)
          : undefined;
      const ep =
        episodeNumber && s
          ? s.episodes.find((e) => e.episodeNumber === episodeNumber)
          : undefined;

      const filename = makeDownloadFilename({
        title: media.title,
        type: media.type,
        seasonNumber,
        episodeNumber,
        quality,
      });

      const candidates = await resolveCandidatesForMedia(
        media,
        seasonNumber,
        episodeNumber,
        customVideoUrl,
        referer
      );

      if (abortCtrl.signal.aborted) {
        abortControllersRef.current.delete(downloadId);
        return { ok: false, error: 'Download cancelled.', downloadId };
      }

      let verifiedSource: {
        url: string;
        referer?: string;
        contentLength?: number;
      } | null = null;
      let lastProbeError =
        'No direct downloadable .mp4 or .m3u8 stream was found for this title from live servers.';

      for (const cand of candidates) {
        if (abortCtrl.signal.aborted) break;
        const probe = await checkDownloadableStream(cand.url, filename, cand.referer);
        if (probe.ok) {
          verifiedSource = {
            url: cand.url,
            referer: cand.referer,
            contentLength: probe.contentLength,
          };
          break;
        }
        if (probe.error) {
          lastProbeError = probe.error;
        }
      }

      if (!verifiedSource) {
        abortControllersRef.current.delete(downloadId);
        if (options?.createQueueItemOnStart) {
          setDownloads((prev) =>
            prev.map((d) =>
              d.id === downloadId
                ? { ...d, status: 'error', errorMessage: lastProbeError }
                : d
            )
          );
        }
        return { ok: false, error: lastProbeError, downloadId };
      }

      const estimatedMb = options?.initialEstimatedSizeMb || 1200;
      const initialItem: DownloadedItem = {
        id: downloadId,
        mediaId: media.id,
        tmdbId: media.tmdbId,
        imdbId: media.imdbId,
        trailerYoutubeId: media.trailerYoutubeId,
        title: media.title,
        type: media.type,
        seasonNumber,
        episodeNumber,
        episodeTitle: ep?.title,
        posterUrl: media.posterUrl,
        backdropUrl: media.backdropUrl,
        quality,
        sizeMb: 0,
        downloadedBytes: 0,
        totalBytes: verifiedSource.contentLength,
        downloadedAt: Date.now(),
        status: 'downloading',
        progress: 0,
        audioTrack,
        subtitleTrack,
        videoUrl: verifiedSource.url,
        referer: verifiedSource.referer,
        hasLocalBlob: false,
        expiresInDays: 30,
      };

      setDownloads((prev) => {
        const filtered = prev.filter((d) => d.id !== downloadId);
        return [initialItem, ...filtered];
      });

      const endpoint = buildDownloadStreamUrl(verifiedSource.url, filename, {
        referer: verifiedSource.referer,
        quality,
      });

      let res: Response;
      try {
        res = await fetch(endpoint, { signal: abortCtrl.signal });
        if (!res.ok || !res.body) {
          let errMsg = `Download failed (HTTP ${res.status}).`;
          try {
            const errJson = (await res.json()) as { error?: string };
            if (errJson.error) errMsg = errJson.error;
          } catch {}
          throw new Error(errMsg);
        }
      } catch (err) {
        abortControllersRef.current.delete(downloadId);

        if (cancelledIdsRef.current.has(downloadId)) {
          cancelledIdsRef.current.delete(downloadId);
          return { ok: false, error: 'Download removed.', downloadId };
        }

        if (pausedIdsRef.current.has(downloadId)) {
          pausedIdsRef.current.delete(downloadId);
          setDownloads((prev) =>
            prev.map((d) =>
              d.id === downloadId ? { ...d, status: 'paused', errorMessage: undefined } : d
            )
          );
          return { ok: false, error: 'Download paused.', downloadId };
        }

        const msg = err instanceof Error ? err.message : 'Download stream error.';
        if (options?.createQueueItemOnStart) {
          setDownloads((prev) =>
            prev.map((d) =>
              d.id === downloadId ? { ...d, status: 'error', errorMessage: msg } : d
            )
          );
        } else {
          setDownloads((prev) => prev.filter((d) => d.id !== downloadId));
        }
        return { ok: false, error: msg, downloadId };
      }

      const pumpStream = async (): Promise<StartDownloadResponse> => {
        try {
          const headerLen = Number(res.headers.get('content-length') || '0');
          const knownTotalBytes =
            Number.isFinite(headerLen) && headerLen > 0
              ? headerLen
              : verifiedSource.contentLength || 0;
          const estimatedTotalBytes = knownTotalBytes || estimatedMb * 1024 * 1024;

          const reader = res.body!.getReader();
          const chunks: BlobPart[] = [];
          let receivedBytes = 0;
          let lastUiUpdateAt = 0;

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const copy = new Uint8Array(value.byteLength);
              copy.set(value);
              chunks.push(copy);
              receivedBytes += value.byteLength;

              const now = Date.now();
              if (now - lastUiUpdateAt >= 280) {
                lastUiUpdateAt = now;
                const pct = knownTotalBytes
                  ? Math.min(99, Math.max(1, Math.round((receivedBytes / knownTotalBytes) * 100)))
                  : Math.min(96, Math.max(1, Math.round((receivedBytes / estimatedTotalBytes) * 100)));
                const currentMb = Math.round((receivedBytes / (1024 * 1024)) * 10) / 10;

                setDownloads((prev) =>
                  prev.map((d) =>
                    d.id === downloadId && d.status === 'downloading'
                      ? {
                          ...d,
                          downloadedBytes: receivedBytes,
                          totalBytes: knownTotalBytes || undefined,
                          sizeMb: currentMb,
                          progress: pct,
                        }
                      : d
                  )
                );
              }
            }
          }

          const blob = new Blob(chunks, { type: 'video/mp4' });
          if (blob.size < 4096) {
            throw new Error('The downloaded stream did not produce a valid video file.');
          }

          await saveOfflineVideoBlob(downloadId, blob);

          const prevObjUrl = objectUrlCacheRef.current.get(downloadId);
          if (prevObjUrl) {
            URL.revokeObjectURL(prevObjUrl);
            objectUrlCacheRef.current.delete(downloadId);
          }

          const finalMb = Math.max(0.1, Math.round((blob.size / (1024 * 1024)) * 10) / 10);

          setDownloads((prev) =>
            prev.map((d) =>
              d.id === downloadId
                ? {
                    ...d,
                    status: 'completed',
                    progress: 100,
                    downloadedBytes: blob.size,
                    totalBytes: blob.size,
                    sizeMb: finalMb,
                    hasLocalBlob: true,
                    errorMessage: undefined,
                  }
                : d
            )
          );

          if (saveToDevice) {
            exportBlobToDevice(blob, filename);
          }

          abortControllersRef.current.delete(downloadId);
          return { ok: true, downloadId };
        } catch (err) {
          abortControllersRef.current.delete(downloadId);

          if (cancelledIdsRef.current.has(downloadId)) {
            cancelledIdsRef.current.delete(downloadId);
            return { ok: false, error: 'Download removed.', downloadId };
          }

          if (pausedIdsRef.current.has(downloadId)) {
            pausedIdsRef.current.delete(downloadId);
            setDownloads((prev) =>
              prev.map((d) =>
                d.id === downloadId ? { ...d, status: 'paused', errorMessage: undefined } : d
              )
            );
            return { ok: false, error: 'Download paused.', downloadId };
          }

          const msg = err instanceof Error ? err.message : 'Download stream error.';
          setDownloads((prev) =>
            prev.map((d) =>
              d.id === downloadId ? { ...d, status: 'error', errorMessage: msg } : d
            )
          );
          return { ok: false, error: msg, downloadId };
        }
      };

      if (options?.awaitCompletion) {
        return pumpStream();
      }

      void pumpStream();
      return { ok: true, downloadId };
    },
    [resolveCandidatesForMedia]
  );

  const startDownload = async (
    media: MediaItem,
    quality: DownloadQuality = '1080p',
    seasonNumber?: number,
    episodeNumber?: number,
    audioTrack = 'English (Dolby Atmos)',
    subtitleTrack = 'English [CC]',
    customVideoUrl?: string,
    options?: StartDownloadOptions
  ): Promise<StartDownloadResponse> => {
    const downloadId = makeDownloadId(media.id, quality, seasonNumber, episodeNumber);
    const jobCfg: DownloadJobConfig = {
      media,
      quality,
      seasonNumber,
      episodeNumber,
      audioTrack,
      subtitleTrack,
      customVideoUrl,
      referer: options?.referer,
      saveToDevice: options?.saveToDevice,
    };
    jobConfigsRef.current.set(downloadId, jobCfg);

    let baseSize = 1450;
    if (media.type === 'movie' && media.durationMinutes) {
      baseSize = Math.round(media.durationMinutes * 12);
    } else if (seasonNumber && episodeNumber && media.seasons) {
      const s = media.seasons.find((sn) => sn.seasonNumber === seasonNumber);
      const ep = s?.episodes.find((e) => e.episodeNumber === episodeNumber);
      if (ep?.downloadSizeMb) baseSize = ep.downloadSizeMb;
    }
    const multiplier = quality === '720p' ? 0.6 : quality === '4k' ? 2.4 : 1.0;

    return runRealDownloadPipeline(downloadId, jobCfg, {
      initialEstimatedSizeMb: Math.round(baseSize * multiplier),
    });
  };

  const startBatchDownload = async (
    media: MediaItem,
    episodes: Episode[],
    seasonNumber: number,
    quality: DownloadQuality = '1080p',
    audioTrack = 'English (Dolby Atmos)',
    subtitleTrack = 'English [CC]'
  ) => {
    const multiplier = quality === '720p' ? 0.6 : quality === '4k' ? 2.4 : 1.0;

    // Enqueue episodes first so user sees queue immediately while downloading sequentially
    const queuedItems: DownloadedItem[] = episodes.map((ep, idx) => {
      const downloadId = makeDownloadId(media.id, quality, seasonNumber, ep.episodeNumber);
      const jobCfg: DownloadJobConfig = {
        media,
        quality,
        seasonNumber,
        episodeNumber: ep.episodeNumber,
        audioTrack,
        subtitleTrack,
        customVideoUrl: ep.videoUrl,
      };
      jobConfigsRef.current.set(downloadId, jobCfg);
      return {
        id: downloadId,
        mediaId: media.id,
        tmdbId: media.tmdbId,
        imdbId: media.imdbId,
        trailerYoutubeId: media.trailerYoutubeId,
        title: media.title,
        type: media.type,
        seasonNumber,
        episodeNumber: ep.episodeNumber,
        episodeTitle: ep.title,
        posterUrl: media.posterUrl,
        backdropUrl: media.backdropUrl,
        quality,
        sizeMb: 0,
        downloadedBytes: 0,
        downloadedAt: Date.now() + idx,
        status: 'downloading',
        progress: 0,
        audioTrack,
        subtitleTrack,
        videoUrl: cleanMediaVideoUrl(ep.videoUrl),
        hasLocalBlob: false,
        expiresInDays: 30,
      };
    });

    setDownloads((prev) => {
      const idsToRemove = new Set(queuedItems.map((n) => n.id));
      const filtered = prev.filter((d) => !idsToRemove.has(d.id));
      return [...queuedItems, ...filtered];
    });

    // Run real downloads sequentially in background to avoid saturating browser/ffmpeg connections
    void (async () => {
      for (const ep of episodes) {
        const downloadId = makeDownloadId(media.id, quality, seasonNumber, ep.episodeNumber);
        if (cancelledIdsRef.current.has(downloadId)) continue;
        const cfg = jobConfigsRef.current.get(downloadId);
        if (!cfg) continue;
        const estMb = Math.round((ep.downloadSizeMb || 950) * multiplier);
        await runRealDownloadPipeline(downloadId, cfg, {
          initialEstimatedSizeMb: estMb,
          createQueueItemOnStart: true,
          awaitCompletion: true,
        });
      }
    })();
  };

  const pauseDownload = (downloadId: string) => {
    const ctrl = abortControllersRef.current.get(downloadId);
    if (ctrl) {
      pausedIdsRef.current.add(downloadId);
      ctrl.abort();
    }
    setDownloads((prev) =>
      prev.map((d) => (d.id === downloadId ? { ...d, status: 'paused' } : d))
    );
  };

  const resumeDownload = (downloadId: string) => {
    const existing = downloads.find((d) => d.id === downloadId);
    const savedCfg = jobConfigsRef.current.get(downloadId);
    if (savedCfg) {
      void runRealDownloadPipeline(downloadId, savedCfg, { createQueueItemOnStart: true });
      return;
    }

    if (!existing) return;
    const reconstructedMedia: MediaItem = {
      id: existing.mediaId,
      tmdbId: existing.tmdbId,
      imdbId: existing.imdbId,
      trailerYoutubeId: existing.trailerYoutubeId,
      title: existing.title,
      type: existing.type,
      year: 2025,
      rating: existing.type === 'series' ? 'TV-14' : 'PG-13',
      imdbScore: 0,
      rottenTomatoesScore: 0,
      duration: existing.type === 'series' ? 'Series' : 'Feature',
      genres: [],
      platforms: ['Netflix'],
      primaryPlatform: 'Netflix',
      description: '',
      tagline: '',
      cast: [],
      posterUrl: existing.posterUrl,
      backdropUrl: existing.backdropUrl,
      videoPreviewUrl: existing.videoUrl,
      audioTracks: [existing.audioTrack],
      subtitles: [existing.subtitleTrack],
      features: ['HD'],
      moodTags: [],
    };
    const fallbackCfg: DownloadJobConfig = {
      media: reconstructedMedia,
      quality: existing.quality,
      seasonNumber: existing.seasonNumber,
      episodeNumber: existing.episodeNumber,
      audioTrack: existing.audioTrack,
      subtitleTrack: existing.subtitleTrack,
      customVideoUrl: existing.videoUrl || undefined,
      referer: existing.referer,
    };
    jobConfigsRef.current.set(downloadId, fallbackCfg);
    void runRealDownloadPipeline(downloadId, fallbackCfg, { createQueueItemOnStart: true });
  };

  const removeDownload = (downloadId: string) => {
    const ctrl = abortControllersRef.current.get(downloadId);
    if (ctrl) {
      cancelledIdsRef.current.add(downloadId);
      ctrl.abort();
      abortControllersRef.current.delete(downloadId);
    }
    const objUrl = objectUrlCacheRef.current.get(downloadId);
    if (objUrl) {
      URL.revokeObjectURL(objUrl);
      objectUrlCacheRef.current.delete(downloadId);
    }
    jobConfigsRef.current.delete(downloadId);
    void deleteOfflineVideoBlob(downloadId);
    setDownloads((prev) => prev.filter((d) => d.id !== downloadId));
  };

  const clearAllDownloads = () => {
    abortControllersRef.current.forEach((ctrl, id) => {
      cancelledIdsRef.current.add(id);
      ctrl.abort();
    });
    abortControllersRef.current.clear();
    objectUrlCacheRef.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrlCacheRef.current.clear();
    jobConfigsRef.current.clear();
    void clearAllOfflineVideoBlobs();
    setDownloads([]);
  };

  const isMediaDownloaded = (
    mediaId: string,
    seasonNumber?: number,
    episodeNumber?: number
  ) => {
    return downloads.some((d) => {
      if (d.mediaId !== mediaId) return false;
      if (seasonNumber !== undefined && d.seasonNumber !== seasonNumber) return false;
      if (episodeNumber !== undefined && d.episodeNumber !== episodeNumber) return false;
      return d.status === 'completed' && Boolean(d.hasLocalBlob);
    });
  };

  const getDownloadedMedia = (
    mediaId: string,
    seasonNumber?: number,
    episodeNumber?: number
  ) => {
    return downloads.find((d) => {
      if (d.mediaId !== mediaId) return false;
      if (seasonNumber !== undefined && d.seasonNumber !== seasonNumber) return false;
      if (episodeNumber !== undefined && d.episodeNumber !== episodeNumber) return false;
      return d.status === 'completed' && Boolean(d.hasLocalBlob);
    });
  };

  const getOfflinePlaybackUrl = useCallback(async (downloadId: string): Promise<string | null> => {
    const cachedUrl = objectUrlCacheRef.current.get(downloadId);
    if (cachedUrl) return cachedUrl;
    const blob = await getOfflineVideoBlob(downloadId);
    if (!blob || blob.size === 0) return null;
    const objUrl = URL.createObjectURL(blob);
    objectUrlCacheRef.current.set(downloadId, objUrl);
    return objUrl;
  }, []);

  const exportDownloadToDevice = useCallback(
    async (downloadId: string): Promise<{ ok: boolean; error?: string }> => {
      const item = downloads.find((d) => d.id === downloadId);
      if (!item) {
        return { ok: false, error: 'Download entry not found.' };
      }
      const filename = makeDownloadFilename(item);
      const blob = await getOfflineVideoBlob(downloadId);
      if (blob && blob.size > 0) {
        exportBlobToDevice(blob, filename);
        return { ok: true };
      }
      if (isDirectStreamUrl(item.videoUrl)) {
        return downloadVideoFile(item.videoUrl, filename, {
          referer: item.referer,
          quality: item.quality,
        });
      }
      return {
        ok: false,
        error: 'No saved offline video file or direct stream URL found for this item.',
      };
    },
    [downloads]
  );

  const storageStats = useMemo(() => {
    const usedByMullahMaxMb = downloads
      .filter((d) => d.status === 'completed' && d.hasLocalBlob)
      .reduce((sum, d) => {
        if (d.downloadedBytes && d.downloadedBytes > 0) {
          return sum + d.downloadedBytes / (1024 * 1024);
        }
        return sum + (d.sizeMb || 0);
      }, 0);

    const totalDeviceMb = Math.max(storageEstimate.quotaMb, usedByMullahMaxMb);
    const usedBySystemMb = Math.max(0, storageEstimate.usageMb - usedByMullahMaxMb);
    const freeSpaceMb = Math.max(0, totalDeviceMb - storageEstimate.usageMb);

    return {
      totalDeviceMb,
      usedByMullahMaxMb: Math.round(usedByMullahMaxMb * 10) / 10,
      usedBySystemMb: Math.round(usedBySystemMb * 10) / 10,
      freeSpaceMb: Math.round(freeSpaceMb * 10) / 10,
    };
  }, [downloads, storageEstimate]);

  return (
    <OfflineContext.Provider
      value={{
        downloads,
        isOffline,
        isSimulatedOffline,
        toggleSimulatedOffline,
        startDownload,
        startBatchDownload,
        pauseDownload,
        resumeDownload,
        removeDownload,
        clearAllDownloads,
        isMediaDownloaded,
        getDownloadedMedia,
        getOfflinePlaybackUrl,
        exportDownloadToDevice,
        storageStats,
      }}
    >
      {children}
    </OfflineContext.Provider>
  );
};

export const useOffline = () => {
  const context = useContext(OfflineContext);
  if (!context) {
    throw new Error('useOffline must be used within an OfflineProvider');
  }
  return context;
};
