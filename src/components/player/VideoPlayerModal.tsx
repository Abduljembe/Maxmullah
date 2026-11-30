import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Maximize2,
  Minimize2,
  X,
  HardDrive,
  ListVideo,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Check,
  Server,
} from 'lucide-react';
import Hls from 'hls.js';
import { MediaItem } from '../../types';
import { useOffline } from '../../context/OfflineContext';
import { useProfile } from '../../context/ProfileContext';
import { ensureMediaSeasons } from '../../utils/seriesUtils';
import { isDirectStreamUrl } from '../../utils/fileDownloader';
import {
  generateStreamSource,
  AnyServerId,
  VIDUKI_SERVERS,
  getVideoProviderConfig,
  fetchLiveServerSources,
  getCachedLiveServerSources,
  LiveServerSourcesResponse,
  DirectStreamCandidate,
  VixSrcPlayerEvent,
  VidLinkMediaDataEvent,
  VidLinkMediaProgressEntry,
  getSavedResumeSeconds,
  saveResumeSeconds,
  getVidLinkResumeSeconds,
  saveVidLinkMediaData,
  formatResumeTime,
  isLikelyAnime,
  buildProxiedMediaUrl,
  isNestedPreviewFrame,
} from '../../services/videoProviderService';
import { injectAdShieldIntoIframe, prewarmStreamUrl } from '../../utils/adBlocker';

interface VideoPlayerModalProps {
  media: MediaItem;
  seasonNumber?: number;
  episodeNumber?: number;
  startOver?: boolean;
  preferOffline?: boolean;
  onClose: () => void;
  onSelectEpisode?: (seasonNum: number, episodeNum: number) => void;
}

const DEFAULT_FALLBACK_QUEUE: AnyServerId[] = isNestedPreviewFrame()
  ? [
      'vidspark',
      'vidnest',
      'vidlink',
      'vidsrc_su',
      'vixsrc',
      'vidsrc_sh',
      'videasy',
      'vidsrc_mov',
      'vidsrc_win',
      'vidsrc',
    ]
  : [
      'vidspark',
      'vidnest',
      'vidlink',
      'autoembed',
      'vidsrc_su',
      'vixsrc',
      'vidsrc_sh',
      'videasy',
      'vidsrc_mov',
      'vidsrc_win',
      'vidsrc',
    ];
const SANDBOX_SAFE_SERVERS = new Set<AnyServerId>([
  'vidspark',
  'vidnest',
  'videasy',
  'vidsrc_mov',
  'vidsrc_win',
  'vidsrc',
]);
const DEPRECATED_QUEUE_SERVERS = new Set<AnyServerId>([
  'vidfast',
  'superembed',
  '2embed',
  'primesrc',
  ...(isNestedPreviewFrame() ? (['autoembed', 'vidsrc_wtf'] as AnyServerId[]) : []),
]);

export const VideoPlayerModal: React.FC<VideoPlayerModalProps> = ({
  media,
  seasonNumber = 1,
  episodeNumber = 1,
  startOver = false,
  preferOffline = false,
  onClose,
  onSelectEpisode,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const resumeAppliedRef = useRef<boolean>(false);
  const initialSeekRef = useRef<number>(0);
  const embedLastPosRef = useRef<{
    cur: number;
    dur: number;
    season: number;
    episode: number;
  } | null>(null);
  const controlsTimeoutRef = useRef<number | null>(null);
  const lastSavedProgressSecRef = useRef<number>(0);
  const resolvedIdentityRef = useRef<string>('');
  const hasMediaStartedRef = useRef<boolean>(false);
  const initializedResumeKeyRef = useRef<string>(
    `${media.id}:${media.tmdbId || ''}:${seasonNumber || 1}:${episodeNumber || 1}:${startOver ? '1' : '0'}`
  );
  const latestMediaRef = useRef<MediaItem>(media);
  latestMediaRef.current = media;

  const { isMediaDownloaded, getDownloadedMedia, getOfflinePlaybackUrl, isOffline } = useOffline();
  const { updateWatchProgress, getWatchProgressForMedia } = useProfile();

  const [currentSeason, setCurrentSeason] = useState<number>(seasonNumber || 1);
  const [currentEpisode, setCurrentEpisode] = useState<number>(episodeNumber || 1);
  const [drawerSeason, setDrawerSeason] = useState<number>(seasonNumber || 1);
  const [resumedBannerSec, setResumedBannerSec] = useState<number | null>(null);
  const [offlinePlaybackUrl, setOfflinePlaybackUrl] = useState<string>('');

  useEffect(() => {
    if (seasonNumber) {
      setCurrentSeason(seasonNumber);
      setDrawerSeason(seasonNumber);
    }
    if (episodeNumber) setCurrentEpisode(episodeNumber);
  }, [seasonNumber, episodeNumber]);

  const isDownloaded = isMediaDownloaded(media.id, currentSeason, currentEpisode);
  const downloadedItem = getDownloadedMedia(media.id, currentSeason, currentEpisode);
  const hasPlayableDownloadedFile = Boolean(
    downloadedItem?.hasLocalBlob || isDirectStreamUrl(downloadedItem?.videoUrl)
  );

  useEffect(() => {
    let cancelled = false;
    if (!downloadedItem?.id || !downloadedItem.hasLocalBlob) {
      setOfflinePlaybackUrl('');
      return;
    }
    void getOfflinePlaybackUrl(downloadedItem.id).then((url) => {
      if (!cancelled) {
        setOfflinePlaybackUrl(url || '');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [downloadedItem?.id, downloadedItem?.hasLocalBlob, getOfflinePlaybackUrl]);

  const buildDirectCandidates = useCallback(
    (
      res: LiveServerSourcesResponse | null | undefined,
      subFallback: string,
      subLabelFallback: string
    ): DirectStreamCandidate[] => {
      const list: DirectStreamCandidate[] = [];
      const seen = new Set<string>();
      const pushUnique = (cand: DirectStreamCandidate | null | undefined) => {
        if (!cand?.url || !isDirectStreamUrl(cand.url)) return;
        const cleanUrl = cand.url.trim();
        if (seen.has(cleanUrl)) return;
        seen.add(cleanUrl);
        list.push({
          ...cand,
          url: cleanUrl,
          subtitleUrl: cand.subtitleUrl || subFallback || undefined,
          subtitleLabel: cand.subtitleLabel || subLabelFallback || 'English',
        });
      };

      if (res?.directStreamUrl) {
        pushUnique({
          url: res.directStreamUrl,
          subtitleUrl: res.directStreamSubtitleUrl,
          subtitleLabel: res.directStreamSubtitleLabel,
          referer: res.directStreamReferer,
          needsProxy: res.directStreamNeedsProxy,
          codec: res.directStreamCodec,
        });
      }
      if (Array.isArray(res?.directStreamFallbacks)) {
        for (const fb of res.directStreamFallbacks) {
          pushUnique(fb);
        }
      }
      if (media.videoPreviewUrl && isDirectStreamUrl(media.videoPreviewUrl)) {
        pushUnique({
          url: media.videoPreviewUrl,
          needsProxy: false,
        });
      }
      return list;
    },
    [media.videoPreviewUrl]
  );

  const [providerCfg] = useState(() => getVideoProviderConfig());

  const initialCachedSources = getCachedLiveServerSources(media, seasonNumber || 1, episodeNumber || 1);
  const initialCandidates = buildDirectCandidates(
    initialCachedSources,
    providerCfg.subFile || '',
    providerCfg.subLabel || 'English'
  );
  const firstInitialCandidate = initialCandidates[0];
  const initialDirectUrl = firstInitialCandidate?.url || '';

  const [playerMode, setPlayerMode] = useState<'stream' | 'native' | 'offline'>(() =>
    (preferOffline || isOffline) && hasPlayableDownloadedFile
      ? 'offline'
      : initialDirectUrl
      ? 'native'
      : 'stream'
  );

  const hasImmediateTmdbId = Boolean(
    media.tmdbId || /^tmdb-(?:movie|tv)-\d+/i.test(media.id || '') || /^\d+$/.test(media.id || '')
  );

  // Automatic server resolution & native-first direct HLS/MP4 playback
  const [isResolvingServer, setIsResolvingServer] = useState<boolean>(
    () =>
      !((preferOffline || isOffline) && hasPlayableDownloadedFile) &&
      !initialDirectUrl
  );
  const [serverQueue, setServerQueue] = useState<AnyServerId[]>(() => {
    const cachedList = initialCachedSources?.availableServers?.filter(
      (s) => !DEPRECATED_QUEUE_SERVERS.has(s)
    );
    const base = cachedList && cachedList.length > 0 ? cachedList : DEFAULT_FALLBACK_QUEUE;
    const pref =
      providerCfg.vidukiServer && !DEPRECATED_QUEUE_SERVERS.has(providerCfg.vidukiServer)
        ? providerCfg.vidukiServer
        : null;
    return pref ? [pref, ...base.filter((s) => s !== pref)] : base;
  });
  const [queueIndex, setQueueIndex] = useState<number>(0);
  const [iframeKey, setIframeKey] = useState<number>(0);
  const [iframeLoaded, setIframeLoaded] = useState<boolean>(false);
  const [revealTimedOut, setRevealTimedOut] = useState<boolean>(false);
  const [serverSwitchMode, setServerSwitchMode] = useState<'auto' | 'manual'>('auto');
  const [serverProbeStatus, setServerProbeStatus] = useState<
    'searching' | 'found' | 'switching' | 'manual' | 'exhausted'
  >(() => (initialDirectUrl ? 'found' : 'searching'));
  const [failedServers, setFailedServers] = useState<string[]>([]);
  const [directCandidates, setDirectCandidates] = useState<DirectStreamCandidate[]>(initialCandidates);
  const [directCandidateIdx, setDirectCandidateIdx] = useState<number>(0);
  const [directStreamUrl, setDirectStreamUrl] = useState<string>(initialDirectUrl);
  const [directSubtitleUrl, setDirectSubtitleUrl] = useState<string>(
    firstInitialCandidate?.subtitleUrl || ''
  );
  const [directSubtitleLabel, setDirectSubtitleLabel] = useState<string>(
    firstInitialCandidate?.subtitleLabel || 'Subtitles'
  );
  const [directReferer, setDirectReferer] = useState<string>(
    firstInitialCandidate?.referer || ''
  );
  const [useProxyForNative, setUseProxyForNative] = useState<boolean>(() =>
    firstInitialCandidate
      ? firstInitialCandidate.needsProxy ?? Boolean(firstInitialCandidate.referer)
      : false
  );
  const [liveSources, setLiveSources] = useState<LiveServerSourcesResponse | null>(
    initialCachedSources
  );

  // Top header & playback status state (video/embed uses its own player controls)
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [showEpisodeDrawer, setShowEpisodeDrawer] = useState(false);
  const [showServerMenu, setShowServerMenu] = useState(false);

  const computeResumeForEpisode = useCallback(
    (sNum: number, eNum: number, forceStartOver = false): number => {
      if (forceStartOver) return 0;
      const localResume = getSavedResumeSeconds(media, sNum, eNum);
      const vidLinkResume = getVidLinkResumeSeconds(media, sNum, eNum);
      const profileEntry = getWatchProgressForMedia(media, sNum, eNum);
      const profileResume =
        profileEntry &&
        profileEntry.progressPercentage < 98 &&
        typeof profileEntry.currentTimeSeconds === 'number' &&
        profileEntry.currentTimeSeconds > 5
          ? Math.floor(profileEntry.currentTimeSeconds)
          : 0;
      return Math.max(localResume, vidLinkResume, profileResume);
    },
    [media, getWatchProgressForMedia]
  );

  const computeResumeRef = useRef(computeResumeForEpisode);
  computeResumeRef.current = computeResumeForEpisode;

  const [startAtSeconds, setStartAtSeconds] = useState<number>(() => {
    const initial = computeResumeForEpisode(seasonNumber || 1, episodeNumber || 1, startOver);
    initialSeekRef.current = initial;
    return initial;
  });

  const activeServer: AnyServerId = serverQueue[queueIndex] || 'vidsrc_su';

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  // Compute initial startAtSeconds strictly ONCE per title/episode/startOver session
  // so background progress saves never mutate activeStreamSource.url or reload a playing player
  useEffect(() => {
    const sessionKey = `${media.id}:${media.tmdbId || ''}:${currentSeason}:${currentEpisode}:${startOver ? '1' : '0'}`;
    if (initializedResumeKeyRef.current === sessionKey) {
      return;
    }
    initializedResumeKeyRef.current = sessionKey;
    hasMediaStartedRef.current = false;
    const resumeSec = computeResumeRef.current(currentSeason, currentEpisode, startOver);
    initialSeekRef.current = resumeSec;
    setStartAtSeconds(resumeSec);
    lastSavedProgressSecRef.current = 0;
    resumeAppliedRef.current = false;
    embedLastPosRef.current = null;
    setResumedBannerSec(null);
  }, [media.id, media.tmdbId, currentSeason, currentEpisode, startOver]);

  useEffect(() => {
    if (!resumedBannerSec || resumedBannerSec <= 5) return;
    const t = window.setTimeout(() => setResumedBannerSec(null), 3500);
    return () => window.clearTimeout(t);
  }, [resumedBannerSec]);

  const mediaIdentityKey = `${media.id}:${media.tmdbId || ''}:${media.imdbId || ''}:${currentSeason}:${currentEpisode}:${(preferOffline || isOffline) && hasPlayableDownloadedFile ? 'offline' : 'online'}`;

  // Automatic backend probe: stops immediately once a working stream/server is resolved for this title/episode
  useEffect(() => {
    const activeMedia = latestMediaRef.current;
    if ((preferOffline || isOffline) && hasPlayableDownloadedFile) {
      resolvedIdentityRef.current = mediaIdentityKey;
      setPlayerMode('offline');
      setIsResolvingServer(false);
      setServerProbeStatus('found');
      return;
    }

    if (resolvedIdentityRef.current === mediaIdentityKey) {
      return;
    }
    resolvedIdentityRef.current = mediaIdentityKey;

    setFailedServers([]);
    setServerSwitchMode('auto');

    const applyResolvedSources = (res: LiveServerSourcesResponse) => {
      setLiveSources(res);
      const candidates = buildDirectCandidates(
        res,
        providerCfg.subFile || '',
        providerCfg.subLabel || 'English'
      );
      setDirectCandidates(candidates);
      setDirectCandidateIdx(0);

      const primaryCand = candidates[0];
      setDirectSubtitleUrl(primaryCand?.subtitleUrl || res.directStreamSubtitleUrl || providerCfg.subFile || '');
      setDirectSubtitleLabel(
        primaryCand?.subtitleLabel || res.directStreamSubtitleLabel || providerCfg.subLabel || 'English'
      );
      setDirectReferer(primaryCand?.referer || res.directStreamReferer || '');

      const verified =
        res.availableServers && res.availableServers.length > 0
          ? res.availableServers.filter((srv) => !DEPRECATED_QUEUE_SERVERS.has(srv))
          : DEFAULT_FALLBACK_QUEUE;

      const preferred =
        providerCfg.vidukiServer && !DEPRECATED_QUEUE_SERVERS.has(providerCfg.vidukiServer)
          ? providerCfg.vidukiServer
          : null;
      const ordered = preferred
        ? [preferred, ...verified.filter((s) => s !== preferred)]
        : verified;

      const nextQueue = ordered.length > 0 ? ordered : DEFAULT_FALLBACK_QUEUE;
      setServerQueue(nextQueue);
      setQueueIndex(0);

      if (primaryCand?.url) {
        setDirectStreamUrl(primaryCand.url);
        setUseProxyForNative(primaryCand.needsProxy ?? Boolean(primaryCand.referer));
        setPlayerMode('native');
        setIsResolvingServer(false);
        setServerProbeStatus('found');
        return;
      }

      setDirectStreamUrl('');
      setPlayerMode('stream');
      setIsResolvingServer(false);
      setServerProbeStatus('found');
      setIframeLoaded(false);
      setRevealTimedOut(false);
      setIframeKey((k) => k + 1);
    };

    const cached = getCachedLiveServerSources(activeMedia, currentSeason, currentEpisode);
    if (cached) {
      applyResolvedSources(cached);
      return;
    }

    let cancelled = false;
    setIsResolvingServer(true);
    setServerProbeStatus('searching');
    setIframeLoaded(false);
    setRevealTimedOut(false);
    setQueueIndex(0);

    const resolveWithTimeout = Promise.race<LiveServerSourcesResponse>([
      fetchLiveServerSources(activeMedia, currentSeason, currentEpisode, { fast: true }),
      new Promise<LiveServerSourcesResponse>((resolve) =>
        window.setTimeout(
          () =>
            resolve({
              vidlinkAvailable: true,
              vixsrcAvailable: false,
              recommendedServer: DEFAULT_FALLBACK_QUEUE[0],
              availableServers: DEFAULT_FALLBACK_QUEUE,
              primeSrcHosts: [],
            }),
          8000
        )
      ),
    ]);

    resolveWithTimeout.then((res) => {
      if (cancelled) return;
      applyResolvedSources(res);
    });

    return () => {
      cancelled = true;
    };
  }, [mediaIdentityKey, currentSeason, currentEpisode, isOffline, preferOffline, hasPlayableDownloadedFile, providerCfg.subFile, providerCfg.subLabel, providerCfg.vidukiServer, buildDirectCandidates]);

  // Never keep the stream embed hidden behind the loading curtain if a subresource tracker stalls onload
  useEffect(() => {
    setRevealTimedOut(false);
    if (isResolvingServer || playerMode !== 'stream' || iframeLoaded) return;

    const revealTimer = window.setTimeout(() => {
      setRevealTimedOut(true);
      setIsPlaying(true);
    }, 2000);

    return () => window.clearTimeout(revealTimer);
  }, [isResolvingServer, playerMode, iframeLoaded, activeServer, currentSeason, currentEpisode, iframeKey]);

  const advanceAutoServer = useCallback(
    (failedId: AnyServerId) => {
      if (hasMediaStartedRef.current) return;
      setFailedServers((prev) => (prev.includes(failedId) ? prev : [...prev, failedId]));
      if (serverSwitchMode !== 'auto') return;

      const nextIdx = serverQueue.findIndex(
        (srv, idx) => idx > queueIndex && srv !== failedId && !failedServers.includes(srv)
      );
      if (nextIdx >= 0) {
        hasMediaStartedRef.current = false;
        setQueueIndex(nextIdx);
        setServerProbeStatus('switching');
        setIframeLoaded(false);
        setRevealTimedOut(false);
        setIframeKey((k) => k + 1);
      } else {
        setServerProbeStatus('exhausted');
      }
    },
    [serverSwitchMode, serverQueue, queueIndex, failedServers]
  );

  // Automatic failover ONLY in Auto mode before the embed has loaded or begun playback
  useEffect(() => {
    if (
      serverSwitchMode !== 'auto' ||
      isResolvingServer ||
      playerMode !== 'stream' ||
      iframeLoaded ||
      hasMediaStartedRef.current ||
      serverProbeStatus === 'exhausted'
    ) {
      return;
    }
    const stallMs = activeServer === 'vidlink' || activeServer === 'vidnest' ? 9500 : 7500;
    const timeout = window.setTimeout(() => {
      if (!hasMediaStartedRef.current) {
        advanceAutoServer(activeServer);
      }
    }, stallMs);

    return () => window.clearTimeout(timeout);
  }, [
    serverSwitchMode,
    isResolvingServer,
    playerMode,
    iframeLoaded,
    serverProbeStatus,
    activeServer,
    advanceAutoServer,
  ]);

  const allSeasons = useMemo(() => ensureMediaSeasons(media), [media]);
  const activeSeason = allSeasons.find((s) => s.seasonNumber === currentSeason) || allSeasons[0];
  const resolvedMalId = liveSources?.resolvedMalId || media.malId;

  const resolvedMedia: MediaItem = useMemo(
    () =>
      liveSources?.resolvedTmdbId || liveSources?.resolvedImdbId || resolvedMalId
        ? {
            ...media,
            tmdbId: liveSources?.resolvedTmdbId || media.tmdbId,
            imdbId: liveSources?.resolvedImdbId || media.imdbId,
            malId: resolvedMalId,
          }
        : media,
    [media, liveSources, resolvedMalId]
  );

  const activeStreamSource = generateStreamSource(
    resolvedMedia,
    currentSeason,
    currentEpisode,
    activeServer,
    {
      primaryColor: 'FFFFFF',
      secondaryColor: '3F3F46',
      iconColor: 'FFFFFF',
      icons: 'vid',
      playerType: providerCfg.playerType,
      showTitle: false,
      showPoster: false,
      autoplay: true,
      nextButton: media.type === 'series',
      lang: providerCfg.preferredLang,
      subFile: providerCfg.subFile,
      subLabel: providerCfg.subLabel,
      startAt: startAtSeconds,
      malId: resolvedMalId,
      animeSubOrDub: providerCfg.animeSubOrDub,
      animeFallback: providerCfg.animeFallback,
      useAnimeMode: isLikelyAnime(media),
      adShieldEnabled: true,
    }
  );

  useEffect(() => {
    if (!isResolvingServer && playerMode === 'stream' && activeStreamSource?.url) {
      prewarmStreamUrl(activeStreamSource.url);
    }
  }, [isResolvingServer, playerMode, activeStreamSource?.url]);

  const persistPlaybackProgress = useCallback(
    (options?: { flush?: boolean; ended?: boolean }) => {
      const targetMedia = latestMediaRef.current;
      let cur = 0;
      let dur = 0;
      let sNum = currentSeason;
      let eNum = currentEpisode;

      if (playerMode === 'native' || playerMode === 'offline') {
        const video = videoRef.current;
        if (!video) return;
        cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      } else if (embedLastPosRef.current) {
        cur = embedLastPosRef.current.cur;
        dur = embedLastPosRef.current.dur;
        sNum = embedLastPosRef.current.season;
        eNum = embedLastPosRef.current.episode;
      }

      if (options?.ended || (dur > 30 && cur / dur >= 0.98)) {
        saveResumeSeconds(targetMedia, 0, sNum, eNum);
        lastSavedProgressSecRef.current = 0;
        void updateWatchProgress(targetMedia, 100, {
          media: targetMedia,
          currentTimeSeconds: 0,
          durationSeconds: dur > 0 ? dur : undefined,
          season: sNum,
          episode: eNum,
          flush: true,
        });
        return;
      }

      if (cur > 5) {
        const pct = dur > 0 ? Math.min(97, Math.max(1, Math.round((cur / dur) * 100))) : 5;
        saveResumeSeconds(targetMedia, cur, sNum, eNum);
        lastSavedProgressSecRef.current = cur;
        void updateWatchProgress(targetMedia, pct, {
          media: targetMedia,
          currentTimeSeconds: cur,
          durationSeconds: dur > 0 ? dur : undefined,
          season: sNum,
          episode: eNum,
          flush: Boolean(options?.flush),
        });
      }
    },
    [playerMode, currentSeason, currentEpisode, updateWatchProgress]
  );

  const persistProgressRef = useRef(persistPlaybackProgress);
  persistProgressRef.current = persistPlaybackProgress;

  useEffect(() => {
    const handlePageHide = () => {
      persistProgressRef.current({ flush: true });
    };
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      persistProgressRef.current({ flush: true });
    };
  }, []);

  const handleCloseWithFlush = useCallback(() => {
    persistPlaybackProgress({ flush: true });
    onClose();
  }, [persistPlaybackProgress, onClose]);

  const handleNavigateEpisode = useCallback(
    (offset: number) => {
      if (media.type !== 'series') return;
      persistPlaybackProgress({ flush: true });
      const currentSeasonData = allSeasons.find((s) => s.seasonNumber === currentSeason);
      const epsCount = currentSeasonData?.episodes.length || 10;

      let targetEp = currentEpisode + offset;
      let targetSeason = currentSeason;

      if (targetEp > epsCount) {
        if (currentSeason < allSeasons.length) {
          targetSeason = currentSeason + 1;
          targetEp = 1;
        } else {
          return;
        }
      } else if (targetEp < 1) {
        if (currentSeason > 1) {
          targetSeason = currentSeason - 1;
          const prevSeasonData = allSeasons.find((s) => s.seasonNumber === targetSeason);
          targetEp = prevSeasonData?.episodes.length || 10;
        } else {
          return;
        }
      }

      setCurrentSeason(targetSeason);
      setCurrentEpisode(targetEp);
      setDrawerSeason(targetSeason);
      onSelectEpisode?.(targetSeason, targetEp);
    },
    [media.type, allSeasons, currentSeason, currentEpisode, onSelectEpisode, persistPlaybackProgress]
  );

  const hasNextEpisode =
    media.type === 'series' &&
    (currentSeason < allSeasons.length ||
      currentEpisode < (activeSeason?.episodes.length || 10));

  // Silent playback & progress tracking via postMessage in stream mode
  useEffect(() => {
    const handlePlayerMessage = (event: MessageEvent) => {
      const origin = event.origin || '';
      const isTrustedPlayerOrigin =
        origin === window.location.origin ||
        origin === 'https://vidlink.pro' ||
        origin.includes('vidspark') ||
        origin.includes('videasy') ||
        origin.includes('vidsrc') ||
        origin.includes('autoembed') ||
        origin.includes('vidnest') ||
        origin.includes('vixsrc') ||
        origin.includes('stellarconductornexus') ||
        origin.includes('nextgencloudfabric');
      if (origin && !isTrustedPlayerOrigin) return;

      const rawData = event.data as
        | Partial<VixSrcPlayerEvent>
        | Partial<VidLinkMediaDataEvent>
        | {
            type?: string;
            event?: string;
            source?: string;
            currentTime?: number;
            duration?: number;
            data?: Record<string, unknown>;
          }
        | null;
      if (!rawData || typeof rawData !== 'object') return;

      if (
        (rawData.type === 'ERROR' ||
          rawData.type === 'VS_EXPIRED' ||
          rawData.type === 'MEDIA_NOT_FOUND' ||
          (rawData as { event?: string }).event === 'error')
      ) {
        if (serverSwitchMode === 'auto') {
          advanceAutoServer(activeServer);
        }
        return;
      }

      if (rawData.type === 'MEDIA_DATA' && 'data' in rawData && rawData.data) {
        saveVidLinkMediaData(rawData.data as VidLinkMediaProgressEntry);
        const dataObj = rawData.data as
          | VidLinkMediaProgressEntry
          | Record<string, VidLinkMediaProgressEntry>;
        const targetKey = resolvedMedia.tmdbId ? String(resolvedMedia.tmdbId) : '';
        const matchedEntry: VidLinkMediaProgressEntry | undefined =
          'progress' in dataObj && dataObj.progress
            ? (dataObj as VidLinkMediaProgressEntry)
            : (targetKey
                ? (dataObj as Record<string, VidLinkMediaProgressEntry>)[targetKey]
                : undefined) ||
              Object.values(dataObj as Record<string, VidLinkMediaProgressEntry>)[0];

        if (matchedEntry?.progress?.duration && matchedEntry.progress.duration > 0) {
          const watched = matchedEntry.progress.watched || 0;
          if (watched > 1) {
            hasMediaStartedRef.current = true;
            setIframeLoaded(true);
            setIsPlaying(true);
          }
          const dur = matchedEntry.progress.duration;
          const pct = Math.min(99, Math.max(1, Math.round((watched / dur) * 100)));
          const sNum = matchedEntry.last_season_watched
            ? parseInt(matchedEntry.last_season_watched, 10) || currentSeason
            : currentSeason;
          const eNum = matchedEntry.last_episode_watched
            ? parseInt(matchedEntry.last_episode_watched, 10) || currentEpisode
            : currentEpisode;
          embedLastPosRef.current = { cur: watched, dur, season: sNum, episode: eNum };
          if (watched > 5) saveResumeSeconds(media, watched, sNum, eNum);
          void updateWatchProgress(media, pct, {
            media,
            currentTimeSeconds: watched,
            durationSeconds: dur,
            season: sNum,
            episode: eNum,
            flush: false,
          });
        }
        return;
      }

      const isVidSparkEvent =
        (rawData as { source?: string }).source === 'vidspark-player' &&
        typeof (rawData as { event?: string }).event === 'string';

      if (!isVidSparkEvent && (rawData.type !== 'PLAYER_EVENT' || !('data' in rawData) || !rawData.data)) {
        return;
      }

      const eventPayload = isVidSparkEvent
        ? (rawData as {
            event?: string;
            currentTime?: number;
            duration?: number;
            season?: number;
            episode?: number;
          })
        : (rawData as VixSrcPlayerEvent).data;

      const {
        event: playerEvent,
        currentTime: evTime,
        duration: evDur,
        season: evSeason,
        episode: evEpisode,
      } = eventPayload;
      const curSec = typeof evTime === 'number' && Number.isFinite(evTime) ? evTime : 0;
      const totalSec = typeof evDur === 'number' && Number.isFinite(evDur) ? evDur : 0;
      const effSeason = typeof evSeason === 'number' && evSeason > 0 ? evSeason : currentSeason;
      const effEpisode = typeof evEpisode === 'number' && evEpisode > 0 ? evEpisode : currentEpisode;

      if (curSec > 0 || totalSec > 0) {
        embedLastPosRef.current = {
          cur: curSec,
          dur: totalSec,
          season: effSeason,
          episode: effEpisode,
        };
      }

      if (playerEvent === 'play') {
        hasMediaStartedRef.current = true;
        setIsPlaying(true);
        setIframeLoaded(true);
      } else if (playerEvent === 'pause' || playerEvent === 'seeked') {
        if (playerEvent === 'pause') {
          setIsPlaying(false);
        }
        if (curSec > 5) {
          saveResumeSeconds(media, curSec, effSeason, effEpisode);
          const pct = totalSec > 0 ? Math.min(97, Math.round((curSec / totalSec) * 100)) : 5;
          void updateWatchProgress(media, pct, {
            media,
            currentTimeSeconds: curSec,
            durationSeconds: totalSec > 0 ? totalSec : undefined,
            season: effSeason,
            episode: effEpisode,
            flush: playerEvent === 'pause',
          });
        }
      } else if (playerEvent === 'timeupdate') {
        if (curSec > 1) {
          hasMediaStartedRef.current = true;
        }
        setIsPlaying(true);
        setIframeLoaded(true);
        if (curSec > 5 && Math.abs(curSec - lastSavedProgressSecRef.current) >= 5) {
          lastSavedProgressSecRef.current = curSec;
          saveResumeSeconds(media, curSec, effSeason, effEpisode);
          const pct = totalSec > 0 ? Math.min(97, Math.round((curSec / totalSec) * 100)) : 5;
          void updateWatchProgress(media, pct, {
            media,
            currentTimeSeconds: curSec,
            durationSeconds: totalSec > 0 ? totalSec : undefined,
            season: effSeason,
            episode: effEpisode,
            flush: false,
          });
        }
      } else if (playerEvent === 'ended') {
        setIsPlaying(false);
        saveResumeSeconds(media, 0, effSeason, effEpisode);
        void updateWatchProgress(media, 100, {
          media,
          currentTimeSeconds: 0,
          durationSeconds: totalSec > 0 ? totalSec : undefined,
          season: effSeason,
          episode: effEpisode,
          flush: true,
        });
        if (media.type === 'series' && hasNextEpisode) {
          handleNavigateEpisode(1);
        }
      }
    };

    window.addEventListener('message', handlePlayerMessage);
    return () => window.removeEventListener('message', handlePlayerMessage);
  }, [
    media,
    resolvedMedia.tmdbId,
    currentSeason,
    currentEpisode,
    hasNextEpisode,
    updateWatchProgress,
    serverSwitchMode,
    activeServer,
    advanceAutoServer,
    handleNavigateEpisode,
  ]);

  const toggleFullscreen = useCallback(() => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }, []);

  // Keyboard shortcuts for closing modal & fullscreen while letting the movie player handle its own playback keys
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const targetTag = (e.target as HTMLElement)?.tagName;
      if (targetTag === 'INPUT' || targetTag === 'TEXTAREA') return;

      if (e.key === 'Escape') {
        if (showServerMenu) {
          setShowServerMenu(false);
          return;
        }
        if (showEpisodeDrawer) {
          setShowEpisodeDrawer(false);
          return;
        }
        if (!document.fullscreenElement) handleCloseWithFlush();
        return;
      }

      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showServerMenu, showEpisodeDrawer, handleCloseWithFlush, toggleFullscreen]);

  const handleMouseMove = useCallback(() => {
    setShowControls(true);
    if (controlsTimeoutRef.current) {
      window.clearTimeout(controlsTimeoutRef.current);
    }
    controlsTimeoutRef.current = window.setTimeout(() => {
      if ((isPlaying || playerMode === 'stream') && !showServerMenu && !showEpisodeDrawer) {
        setShowControls(false);
      }
    }, 2800);
  }, [isPlaying, playerMode, showServerMenu, showEpisodeDrawer]);

  // Auto-hide top header smoothly once playback starts
  useEffect(() => {
    if (!isPlaying || showServerMenu || showEpisodeDrawer || !showControls) return;
    if (controlsTimeoutRef.current) {
      window.clearTimeout(controlsTimeoutRef.current);
    }
    controlsTimeoutRef.current = window.setTimeout(() => {
      setShowControls(false);
    }, 2800);
    return () => {
      if (controlsTimeoutRef.current) {
        window.clearTimeout(controlsTimeoutRef.current);
      }
    };
  }, [isPlaying, showServerMenu, showEpisodeDrawer, showControls]);

  // Effective native playback URL (direct CDN first, seamless /api/stream-proxy fallback on CORS/network failure)
  const rawNativeSource =
    playerMode === 'offline'
      ? offlinePlaybackUrl || downloadedItem?.videoUrl || ''
      : directStreamUrl.trim() || media.videoPreviewUrl || '';

  const effectiveNativeSource =
    playerMode === 'native' && useProxyForNative && rawNativeSource.startsWith('http')
      ? buildProxiedMediaUrl(rawNativeSource, directReferer || undefined)
      : rawNativeSource;

  const proxiedSubtitleUrl = useMemo(() => {
    if (!directSubtitleUrl) return '';
    return buildProxiedMediaUrl(directSubtitleUrl, directReferer || undefined);
  }, [directSubtitleUrl, directReferer]);

  const handleNativeSourceError = useCallback(() => {
    if (playerMode !== 'native') return;

    // Step 1: If direct CDN bypassed proxy and failed (e.g. strict CORS), retry via proxy cleanly
    if (!useProxyForNative && rawNativeSource.startsWith('http')) {
      setUseProxyForNative(true);
      setIsLoading(true);
      return;
    }

    if (serverSwitchMode === 'manual') {
      setIsLoading(false);
      setServerProbeStatus('exhausted');
      return;
    }

    // Step 2: Seamlessly promote to next verified direct HLS/MP4 candidate (e.g. rogflix / onehd)
    const nextIdx = directCandidateIdx + 1;
    if (nextIdx < directCandidates.length) {
      const nextCand = directCandidates[nextIdx];
      const currentProgress = videoRef.current?.currentTime || 0;
      if (currentProgress > 5) {
        initialSeekRef.current = Math.floor(currentProgress);
        setStartAtSeconds(Math.floor(currentProgress));
        resumeAppliedRef.current = false;
      }
      setDirectCandidateIdx(nextIdx);
      setDirectStreamUrl(nextCand.url);
      setDirectSubtitleUrl(nextCand.subtitleUrl || providerCfg.subFile || '');
      setDirectSubtitleLabel(nextCand.subtitleLabel || providerCfg.subLabel || 'English');
      setDirectReferer(nextCand.referer || '');
      setUseProxyForNative(nextCand.needsProxy ?? Boolean(nextCand.referer));
      setServerProbeStatus('switching');
      setIsLoading(true);
      return;
    }

    // Step 3: Final fallback to verified embed queue if all direct streams fail
    setServerProbeStatus('switching');
    setPlayerMode('stream');
    setQueueIndex(0);
    setIframeLoaded(false);
    setRevealTimedOut(false);
    setIframeKey((k) => k + 1);
  }, [
    playerMode,
    useProxyForNative,
    rawNativeSource,
    serverSwitchMode,
    directCandidateIdx,
    directCandidates,
    providerCfg.subFile,
    providerCfg.subLabel,
  ]);

  const handleNativeSourceErrorRef = useRef(handleNativeSourceError);
  handleNativeSourceErrorRef.current = handleNativeSourceError;

  const isWaitingForOfflineBlob =
    playerMode === 'offline' && Boolean(downloadedItem?.hasLocalBlob) && !offlinePlaybackUrl;

  // Native HTML5 / HLS video engine with smart ABR, codec preference, buffer stability & recovery
  useEffect(() => {
    if (playerMode !== 'native' && playerMode !== 'offline') return;
    const video = videoRef.current;
    if (!video) return;

    if (isWaitingForOfflineBlob) {
      setIsLoading(true);
      return;
    }

    if (!isDirectStreamUrl(rawNativeSource)) {
      setPlayerMode('stream');
      return;
    }

    setIsLoading(true);

    const attemptAutoPlay = () => {
      video
        .play()
        .then(() => {
          setIsPlaying(true);
          setIsLoading(false);
        })
        .catch(() => {
          video.muted = true;
          video
            .play()
            .then(() => {
              setIsPlaying(true);
              setIsLoading(false);
            })
            .catch(() => {
              setIsPlaying(false);
              setIsLoading(false);
            });
        });
    };

    const looksLikeHls =
      /\.m3u8(\?|$)/i.test(rawNativeSource) ||
      effectiveNativeSource.includes('/api/jellyfin-stream/');

    if (looksLikeHls && Hls.isSupported()) {
      if (hlsRef.current) hlsRef.current.destroy();

      const supportsHevc =
        typeof MediaSource !== 'undefined' &&
        (MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L90.90"') ||
          MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L90.90"'));

      const initialSeek = initialSeekRef.current > 5 ? initialSeekRef.current : -1;
      let mediaRecoveryCount = 0;
      let steppedDownNetworkError = false;
      let lowestHdLevelIndex = -1;

      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startLevel: -1,
        capLevelToPlayerSize: false,
        abrEwmaDefaultEstimate: 12_000_000, // Start ABR at 12 Mbps so 1080p/720p selects cleanly without low-res cold starts
        abrEwmaFastVoD: 3,
        abrEwmaSlowVoD: 9,
        abrBandWidthFactor: 0.9,
        abrBandWidthUpFactor: 0.7,
        startPosition: initialSeek,
        maxBufferLength: 35,
        maxMaxBufferLength: 90,
        maxBufferHole: 0.5,
        nudgeMaxRetry: 5,
        manifestLoadingTimeOut: 12000,
        manifestLoadingMaxRetry: 3,
        manifestLoadingRetryDelay: 500,
        levelLoadingTimeOut: 12000,
        levelLoadingMaxRetry: 3,
        fragLoadingTimeOut: 18000,
        fragLoadingMaxRetry: 5,
        fragLoadingRetryDelay: 500,
        backBufferLength: 60,
      });

      hls.loadSource(effectiveNativeSource);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_ev, data) => {
        const avcIndices: number[] = [];
        const rawLevels = data.levels.map((lvl, index) => {
          const codecStr = `${lvl.videoCodec || ''} ${lvl.codecSet || ''}`.toLowerCase();
          const isHevcLevel = /(hvc1|hev1)/.test(codecStr);
          if (!isHevcLevel) avcIndices.push(index);
          const effectiveHeight =
            lvl.height && lvl.height > 0
              ? lvl.height
              : lvl.bitrate >= 3_500_000
                ? 1080
                : lvl.bitrate >= 1_500_000
                  ? 720
                  : 480;
          return { lvl, index, isHevcLevel, effectiveHeight };
        });

        const playableLevels =
          !supportsHevc && avcIndices.length > 0
            ? rawLevels.filter((item) => !item.isHevcLevel)
            : rawLevels;

        const hdLevels = playableLevels.filter((item) => item.effectiveHeight >= 720);

        if (hdLevels.length > 0) {
          const sortedHdAsc = [...hdLevels].sort(
            (a, b) => a.effectiveHeight - b.effectiveHeight || a.lvl.bitrate - b.lvl.bitrate
          );
          const lowestHd = sortedHdAsc[0];
          const preferred1080 = [...sortedHdAsc]
            .reverse()
            .find((item) => item.effectiveHeight >= 1000 && item.effectiveHeight <= 1440);
          const preferredHd = preferred1080 || sortedHdAsc[sortedHdAsc.length - 1];

          lowestHdLevelIndex = lowestHd.index;
          const floorBitrate = lowestHd.lvl.maxBitrate || lowestHd.lvl.bitrate;
          if (floorBitrate > 0) {
            hls.config.minAutoBitrate = Math.max(1, floorBitrate - 1);
          }
          hls.startLevel = preferredHd.index;
          hls.nextAutoLevel = preferredHd.index;
        } else if (!supportsHevc && avcIndices.length > 0 && avcIndices.length < rawLevels.length) {
          // If browser doesn't decode HEVC cleanly and H.264 levels exist, lock to highest compatible H.264
          hls.nextLevel = avcIndices[avcIndices.length - 1];
        }

        attemptAutoPlay();
      });

      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (!data.fatal) {
          if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR && !video.paused) {
            hls.startLoad();
          }
          return;
        }

        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveryCount < 2) {
          mediaRecoveryCount += 1;
          hls.recoverMediaError();
          return;
        }

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !steppedDownNetworkError) {
          steppedDownNetworkError = true;
          const minAllowed = lowestHdLevelIndex >= 0 ? lowestHdLevelIndex : 0;
          if (hls.currentLevel > minAllowed) {
            const lowerLevel = Math.max(minAllowed, hls.currentLevel - 1);
            hls.nextLevel = lowerLevel;
            hls.currentLevel = lowerLevel;
          }
          hls.startLoad();
          return;
        }

        hls.destroy();
        handleNativeSourceErrorRef.current();
      });

      hlsRef.current = hls;

      return () => {
        hls.destroy();
        hlsRef.current = null;
      };
    }

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    video.src = effectiveNativeSource;
    attemptAutoPlay();

    return () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [playerMode, rawNativeSource, effectiveNativeSource, isWaitingForOfflineBlob]);

  const applyInitialResumeSeek = useCallback((video: HTMLVideoElement | null) => {
    if (!video) return;
    const targetSeek = initialSeekRef.current;
    if (resumeAppliedRef.current || targetSeek <= 5) {
      resumeAppliedRef.current = true;
      return;
    }
    const dur = video.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    if (targetSeek >= dur - 10) {
      resumeAppliedRef.current = true;
      return;
    }
    if (Math.abs(video.currentTime - targetSeek) > 3) {
      try {
        video.currentTime = targetSeek;
      } catch {}
    }
    if (Math.abs(video.currentTime - targetSeek) <= 3) {
      resumeAppliedRef.current = true;
      setResumedBannerSec(targetSeek);
    }
  }, []);

  const handleTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    const cur = video.currentTime;
    setIsLoading(false);

    if (cur > 5 && Math.abs(cur - lastSavedProgressSecRef.current) >= 5) {
      persistPlaybackProgress({ flush: false });
    }
  };

  const serverLabelForId = (id: AnyServerId) => {
    const def = VIDUKI_SERVERS.find((s) => s.id === id);
    return def?.badge || def?.name || id;
  };

  const handleSelectManualServer = (target: 'direct' | AnyServerId) => {
    hasMediaStartedRef.current = false;
    setServerSwitchMode('manual');
    setServerProbeStatus('manual');
    setShowServerMenu(false);

    if (target === 'direct' && directCandidates.length > 0) {
      const cand = directCandidates[0];
      setDirectCandidateIdx(0);
      setDirectStreamUrl(cand.url);
      setDirectSubtitleUrl(cand.subtitleUrl || providerCfg.subFile || '');
      setDirectSubtitleLabel(cand.subtitleLabel || providerCfg.subLabel || 'English');
      setDirectReferer(cand.referer || '');
      setUseProxyForNative(cand.needsProxy ?? Boolean(cand.referer));
      setPlayerMode('native');
      setIsLoading(true);
      return;
    }

    if (target !== 'direct') {
      let targetIdx = serverQueue.indexOf(target);
      if (targetIdx === -1) {
        setServerQueue((prev) => [...prev, target]);
        targetIdx = serverQueue.length;
      }
      setQueueIndex(targetIdx);
      setPlayerMode('stream');
      setIframeLoaded(false);
      setRevealTimedOut(false);
      setIframeKey((k) => k + 1);
    }
  };

  const handleEnableAutoServer = () => {
    setServerSwitchMode('auto');
    setFailedServers([]);
    if (directCandidates.length > 0 && playerMode !== 'native') {
      const cand = directCandidates[0];
      setDirectCandidateIdx(0);
      setDirectStreamUrl(cand.url);
      setDirectSubtitleUrl(cand.subtitleUrl || providerCfg.subFile || '');
      setDirectSubtitleLabel(cand.subtitleLabel || providerCfg.subLabel || 'English');
      setDirectReferer(cand.referer || '');
      setUseProxyForNative(cand.needsProxy ?? Boolean(cand.referer));
      setPlayerMode('native');
      setServerProbeStatus('found');
      setIsLoading(true);
      return;
    }
    if (serverProbeStatus === 'exhausted') {
      setQueueIndex(0);
      setPlayerMode('stream');
      setServerProbeStatus('searching');
      setIframeLoaded(false);
      setRevealTimedOut(false);
      setIframeKey((k) => k + 1);
    } else {
      setServerProbeStatus('found');
    }
  };

  const showDarkLoadingStage =
    (playerMode === 'stream' && (isResolvingServer || (!iframeLoaded && !revealTimedOut))) ||
    ((playerMode === 'native' || playerMode === 'offline') && isLoading);

  const topSubtitleText =
    media.type === 'series'
      ? `Season ${currentSeason} • Episode ${currentEpisode}`
      : `${media.year}${media.durationMinutes ? ` • ${media.durationMinutes} min` : ''}`;

  return (
    <div
      ref={containerRef}
      onMouseMove={handleMouseMove}
      onMouseLeave={() => {
        if ((isPlaying || playerMode === 'stream') && !showServerMenu) setShowControls(false);
      }}
      className="fixed inset-0 z-50 bg-black flex items-center justify-center select-none overflow-hidden"
    >
      {/* Pure Pitch-Black Loading Stage (zero labels, spinner only) */}
      {showDarkLoadingStage && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-black pointer-events-none">
          <Loader2 className="w-10 h-10 text-white/85 animate-spin" />
        </div>
      )}

      {/* 1. EMBED FALLBACK PLAYER (uses its own built-in player controls with zero bottom overlay) */}
      {playerMode === 'stream' && !isResolvingServer && activeStreamSource.url && (
        <div className="w-full h-full relative bg-black overflow-hidden">
          <iframe
            ref={iframeRef}
            key={`player-frame-${activeServer}-${currentSeason}-${currentEpisode}-${iframeKey}`}
            data-mullahmax-player="true"
            src={activeStreamSource.url}
            title={media.title}
            sandbox={
              SANDBOX_SAFE_SERVERS.has(activeServer)
                ? 'allow-scripts allow-same-origin allow-forms allow-presentation'
                : undefined
            }
            onLoad={(e) => {
              injectAdShieldIntoIframe(e.currentTarget);
              setIframeLoaded(true);
              setRevealTimedOut(true);
              setIsPlaying(true);
              setServerProbeStatus(serverSwitchMode === 'manual' ? 'manual' : 'found');
            }}
            onError={() => {
              if (serverSwitchMode === 'auto') {
                advanceAutoServer(activeServer);
              }
            }}
            referrerPolicy="origin"
            allow="autoplay *; fullscreen *; encrypted-media *; picture-in-picture *; accelerometer; gyroscope; clipboard-write; web-share"
            allowFullScreen
            className={`w-full h-full border-0 bg-black transition-opacity duration-150 ${
              iframeLoaded || revealTimedOut ? 'opacity-100' : 'opacity-0'
            }`}
          />
        </div>
      )}

      {/* 2. NATIVE HTML5 & HLS MEDIA PLAYER (uses the movie's own native player controls) */}
      {(playerMode === 'offline' || playerMode === 'native') && (
        <div className="relative w-full h-full flex items-center justify-center bg-black overflow-hidden">
          <video
            ref={videoRef}
            controls
            playsInline
            autoPlay
            preload="auto"
            crossOrigin={proxiedSubtitleUrl ? 'anonymous' : undefined}
            onTimeUpdate={handleTimeUpdate}
            onCanPlay={() => {
              applyInitialResumeSeek(videoRef.current);
              setIsLoading(false);
              setServerProbeStatus(serverSwitchMode === 'manual' ? 'manual' : 'found');
            }}
            onWaiting={() => setIsLoading(true)}
            onPlay={() => setIsPlaying(true)}
            onPause={() => {
              setIsPlaying(false);
              persistPlaybackProgress({ flush: true });
            }}
            onSeeked={() => {
              persistPlaybackProgress({ flush: false });
            }}
            onPlaying={() => {
              hasMediaStartedRef.current = true;
              setIsLoading(false);
              setIsPlaying(true);
              setServerProbeStatus(serverSwitchMode === 'manual' ? 'manual' : 'found');
            }}
            onLoadedData={() => {
              setIsLoading(false);
              setServerProbeStatus(serverSwitchMode === 'manual' ? 'manual' : 'found');
            }}
            onLoadedMetadata={() => {
              applyInitialResumeSeek(videoRef.current);
              setIsLoading(false);
            }}
            onError={handleNativeSourceError}
            onEnded={() => {
              setIsPlaying(false);
              persistPlaybackProgress({ ended: true, flush: true });
              if (media.type === 'series' && hasNextEpisode) {
                handleNavigateEpisode(1);
              }
            }}
            className="w-full h-full object-contain bg-black"
          >
            {proxiedSubtitleUrl && (
              <track
                kind="subtitles"
                src={proxiedSubtitleUrl}
                label={directSubtitleLabel || 'Subtitles'}
                srcLang="en"
              />
            )}
          </video>
        </div>
      )}

      {/* Subtle transient resume confirmation pill */}
      {resumedBannerSec && resumedBannerSec > 5 && (
        <div className="pointer-events-none absolute top-16 left-1/2 -translate-x-1/2 z-40 px-3.5 py-1.5 rounded-full bg-black/80 border border-white/15 backdrop-blur-md text-xs font-semibold text-white/90 shadow-lg">
          Resumed from {formatResumeTime(resumedBannerSec)}
        </div>
      )}

      {/* TOP PLAYER HEADER (Back arrow, Title + Season/Episode or Year, Episodes, Server switcher, Fullscreen) */}
      <div
        className={`absolute top-0 left-0 right-0 px-4 sm:px-6 pt-4 pb-10 bg-gradient-to-b from-black/85 via-black/40 to-transparent flex items-start justify-between z-40 pointer-events-none transition-opacity duration-200 ${
          showDarkLoadingStage || showControls || !isPlaying || showServerMenu ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="pointer-events-auto flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={handleCloseWithFlush}
            className="p-2 rounded-lg text-white/90 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            aria-label="Back"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h1 className="text-sm sm:text-base font-bold text-white leading-tight truncate">
              {media.title}
            </h1>
            <p className="text-xs text-white/60 leading-tight mt-0.5 truncate">
              {topSubtitleText}
            </p>
          </div>
        </div>

        <div className="pointer-events-auto flex items-center gap-2 shrink-0">
          {media.type === 'series' && (
            <div className="flex items-center bg-black/60 p-1 rounded-lg border border-white/10 backdrop-blur-md">
              <button
                type="button"
                onClick={() => handleNavigateEpisode(-1)}
                disabled={currentSeason === 1 && currentEpisode === 1}
                className="p-1.5 rounded text-white/80 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors"
                aria-label="Previous Episode"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setShowEpisodeDrawer(true)}
                className="px-2 py-1 rounded text-white/95 hover:bg-white/10 cursor-pointer transition-colors flex items-center gap-1.5 text-xs font-semibold tabular-nums"
                aria-label="Episodes"
              >
                <ListVideo className="w-4 h-4" />
                <span>S{currentSeason} E{currentEpisode}</span>
              </button>
              <button
                type="button"
                onClick={() => handleNavigateEpisode(1)}
                disabled={!hasNextEpisode}
                className="p-1.5 rounded text-white/80 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors"
                aria-label="Next Episode"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          )}

          {isDownloaded && hasPlayableDownloadedFile && (
            <button
              type="button"
              onClick={() =>
                setPlayerMode(playerMode === 'offline' ? (directStreamUrl ? 'native' : 'stream') : 'offline')
              }
              className={`p-2 rounded-lg border backdrop-blur-md transition-colors cursor-pointer ${
                playerMode === 'offline'
                  ? 'bg-white text-black border-white'
                  : 'bg-black/55 text-white/85 hover:text-white border-white/10'
              }`}
              aria-label="Toggle Downloaded Media"
            >
              <HardDrive className="w-4 h-4" />
            </button>
          )}

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowServerMenu((prev) => !prev)}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 border backdrop-blur-md transition-colors cursor-pointer ${
                showServerMenu
                  ? 'bg-[#252A36] text-white border-white/25'
                  : 'bg-black/60 text-white/85 border-white/10 hover:text-white hover:bg-white/10'
              }`}
              aria-label="Switch Server"
            >
              <Server className="w-3.5 h-3.5 text-white/75" />
              <span className="hidden sm:inline">Server</span>
            </button>

            {showServerMenu && (
              <div className="absolute top-11 right-0 w-60 rounded-xl bg-[#13161E]/95 border border-white/15 backdrop-blur-xl shadow-2xl p-2 text-xs z-50">
                <div className="flex items-center justify-between px-2 py-1.5 mb-1 border-b border-white/10">
                  <span className="text-[11px] font-semibold text-white/75">Playback Mode</span>
                  <div className="flex items-center gap-1 bg-black/50 p-0.5 rounded-md border border-white/10">
                    <button
                      type="button"
                      onClick={handleEnableAutoServer}
                      className={`px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer transition-colors ${
                        serverSwitchMode === 'auto'
                          ? 'bg-[#E50914] text-white'
                          : 'text-white/60 hover:text-white'
                      }`}
                    >
                      Auto
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setServerSwitchMode('manual');
                        setServerProbeStatus('manual');
                      }}
                      className={`px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer transition-colors ${
                        serverSwitchMode === 'manual'
                          ? 'bg-white text-black'
                          : 'text-white/60 hover:text-white'
                      }`}
                    >
                      Manual
                    </button>
                  </div>
                </div>

                <div className="space-y-0.5 max-h-48 overflow-y-auto no-scrollbar">
                  {directCandidates.length > 0 && (
                    <button
                      type="button"
                      onClick={() => handleSelectManualServer('direct')}
                      className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${
                        playerMode === 'native'
                          ? 'bg-white/12 text-white font-semibold'
                          : 'text-slate-300 hover:bg-white/8'
                      }`}
                    >
                      <span>Direct HD</span>
                      {playerMode === 'native' && <Check className="w-3.5 h-3.5 text-white" />}
                    </button>
                  )}

                  {serverQueue.map((srvId) => {
                    const isCurrent = playerMode === 'stream' && activeServer === srvId;
                    const isFailed = failedServers.includes(srvId);
                    return (
                      <button
                        key={srvId}
                        type="button"
                        onClick={() => handleSelectManualServer(srvId)}
                        className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${
                          isCurrent
                            ? 'bg-white/12 text-white font-semibold'
                            : isFailed
                              ? 'text-white/40 hover:bg-white/8 hover:text-white/75'
                              : 'text-slate-200 hover:bg-white/8'
                        }`}
                      >
                        <span className="flex items-center gap-1.5">
                          <span>{serverLabelForId(srvId)}</span>
                          {isFailed && (
                            <span className="text-[10px] text-rose-400/80">unavailable</span>
                          )}
                        </span>
                        {isCurrent && <Check className="w-3.5 h-3.5 text-white" />}
                      </button>
                    );
                  })}
                </div>

                <div className="mt-1.5 pt-1.5 border-t border-white/10 px-2 py-1 text-[11px] text-white/55 flex items-center gap-1.5">
                  {(serverProbeStatus === 'searching' || serverProbeStatus === 'switching') && (
                    <Loader2 className="w-3 h-3 animate-spin text-white/70 shrink-0" />
                  )}
                  <span>
                    {serverProbeStatus === 'searching'
                      ? 'Finding working server...'
                      : serverProbeStatus === 'switching'
                        ? 'Switching to next server...'
                        : serverProbeStatus === 'manual'
                          ? 'Manual server selected'
                          : serverProbeStatus === 'exhausted'
                            ? 'Select a server manually'
                            : 'Found • Search stopped'}
                  </span>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={toggleFullscreen}
            className="p-2 rounded-lg text-white/85 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            aria-label={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
          >
            {isFullscreen ? (
              <Minimize2 className="w-5 h-5" />
            ) : (
              <Maximize2 className="w-5 h-5" />
            )}
          </button>
        </div>
      </div>

      {/* Top edge hover detector so top header stays reachable in embed mode even after auto-hide */}
      {playerMode === 'stream' && !showControls && !showServerMenu && (
        <div
          onMouseEnter={handleMouseMove}
          onMouseMove={handleMouseMove}
          className="absolute top-0 left-0 right-0 h-10 z-30"
        />
      )}

      {/* EPISODE DRAWER FOR SERIES */}
      {showEpisodeDrawer && media.type === 'series' && (
        <div className="absolute top-0 right-0 bottom-0 w-96 max-w-full bg-[#080A0F]/95 border-l border-white/10 p-5 backdrop-blur-2xl overflow-y-auto z-50 flex flex-col">
          <div className="flex items-center justify-between pb-3 border-b border-white/10 mb-3 shrink-0">
            <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
              {allSeasons.map((season) => (
                <button
                  key={season.seasonNumber}
                  onClick={() => setDrawerSeason(season.seasonNumber)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all cursor-pointer border ${
                    drawerSeason === season.seasonNumber
                      ? 'bg-white text-black border-white'
                      : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  S{season.seasonNumber}
                </button>
              ))}
            </div>
            <button
              onClick={() => setShowEpisodeDrawer(false)}
              className="p-1.5 rounded-full bg-white/5 hover:bg-white/15 text-slate-400 hover:text-white transition-colors cursor-pointer shrink-0 ml-2"
              aria-label="Close Episodes"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto space-y-2 py-2 no-scrollbar">
            {allSeasons
              .find((s) => s.seasonNumber === drawerSeason)
              ?.episodes.map((ep) => {
                const isCurrentEp =
                  currentSeason === drawerSeason && currentEpisode === ep.episodeNumber;

                return (
                  <button
                    key={ep.episodeNumber}
                    onClick={() => {
                      persistPlaybackProgress({ flush: true });
                      setCurrentSeason(drawerSeason);
                      setCurrentEpisode(ep.episodeNumber);
                      onSelectEpisode?.(drawerSeason, ep.episodeNumber);
                      setShowEpisodeDrawer(false);
                    }}
                    className={`w-full text-left p-3 rounded-xl border transition-all cursor-pointer ${
                      isCurrentEp
                        ? 'bg-white/15 border-white/40 text-white'
                        : 'bg-white/5 border-white/5 hover:bg-white/10 text-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs font-semibold">
                      <span className="flex items-center gap-2">
                        <span className="font-mono text-white font-bold">
                          E{ep.episodeNumber}
                        </span>
                        <span className="truncate max-w-[200px]">{ep.title}</span>
                      </span>
                      <span className="text-slate-400 font-mono text-[11px]">{ep.duration}</span>
                    </div>
                  </button>
                );
              })}
          </div>
        </div>
      )}
    </div>
  );
};
