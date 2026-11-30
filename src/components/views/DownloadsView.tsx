import React, { useState } from 'react';
import {
  HardDrive,
  Play,
  Trash2,
  Pause,
  Download,
  CheckCircle2,
  ArrowDownToLine,
  AlertCircle,
  RotateCcw,
} from 'lucide-react';
import { DownloadedItem, MediaItem } from '../../types';
import { useOffline } from '../../context/OfflineContext';
import { MEDIA_CATALOG } from '../../data/mediaData';

interface DownloadsViewProps {
  catalog?: MediaItem[];
  onPlayDownloaded: (media: MediaItem, seasonNum?: number, episodeNum?: number) => void;
  onDownloadItem?: (media: MediaItem, seasonNum?: number, episodeNum?: number) => void;
  onExploreCatalog: () => void;
}

function formatSizeMb(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return '0 MB';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb.toFixed(1)} MB`;
}

function formatBytesProgress(downloadedBytes?: number, totalBytes?: number, fallbackMb?: number): string {
  const recMb =
    downloadedBytes && downloadedBytes > 0
      ? downloadedBytes / (1024 * 1024)
      : fallbackMb || 0;
  if (totalBytes && totalBytes > 0) {
    const totalMb = totalBytes / (1024 * 1024);
    return `${formatSizeMb(recMb)} / ${formatSizeMb(totalMb)}`;
  }
  return recMb > 0 ? `${formatSizeMb(recMb)} downloaded` : 'Connecting...';
}

export const DownloadsView: React.FC<DownloadsViewProps> = ({
  catalog = [],
  onPlayDownloaded,
  onDownloadItem,
  onExploreCatalog,
}) => {
  const {
    downloads,
    removeDownload,
    pauseDownload,
    resumeDownload,
    clearAllDownloads,
    exportDownloadToDevice,
    storageStats,
  } = useOffline();

  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const completedDownloads = downloads.filter(
    (d) => d.status === 'completed' && Boolean(d.hasLocalBlob)
  );
  const activeDownloads = downloads.filter(
    (d) => !(d.status === 'completed' && Boolean(d.hasLocalBlob))
  );

  const resolveMediaFromDownload = (item: DownloadedItem): MediaItem => {
    const combinedCatalog = [...catalog, ...MEDIA_CATALOG];
    const parentMedia = combinedCatalog.find(
      (m) =>
        m.id === item.mediaId ||
        (item.tmdbId && m.tmdbId === item.tmdbId) ||
        (item.imdbId && m.imdbId === item.imdbId)
    );

    if (parentMedia) {
      return parentMedia;
    }

    return {
      id: item.mediaId,
      tmdbId: item.tmdbId,
      imdbId: item.imdbId,
      trailerYoutubeId: item.trailerYoutubeId,
      title: item.title,
      type: item.type,
      year: 2024,
      rating: item.type === 'series' ? 'TV-MA' : 'PG-13',
      imdbScore: 8.5,
      rottenTomatoesScore: 90,
      duration: item.type === 'series' ? 'Series' : 'Feature Film',
      genres: ['Cinema', 'Drama'],
      platforms: ['Max', 'Netflix'],
      primaryPlatform: 'Max',
      tagline: 'Saved to My Downloads',
      description: `${item.title} is saved locally for offline playback.`,
      cast: ['Lead Cast'],
      posterUrl: item.posterUrl,
      backdropUrl: item.backdropUrl,
      videoPreviewUrl: item.videoUrl,
      audioTracks: [item.audioTrack || 'English (Dolby Atmos)'],
      subtitles: [item.subtitleTrack || 'English [CC]'],
      features: ['4K Ultra HD'],
      moodTags: ['Downloaded'],
    };
  };

  const handlePlay = (item: DownloadedItem) => {
    const resolved = resolveMediaFromDownload(item);
    onPlayDownloaded(resolved, item.seasonNumber, item.episodeNumber);
  };

  const handleSaveToDevice = async (item: DownloadedItem) => {
    setExportNotice(null);
    const result = await exportDownloadToDevice(item.id);
    if (!result.ok) {
      setExportNotice(result.error || 'Could not export this video file to your device.');
      const resolved = resolveMediaFromDownload(item);
      if (onDownloadItem) {
        onDownloadItem(resolved, item.seasonNumber, item.episodeNumber);
      }
    }
  };

  const totalQuotaMb = Math.max(storageStats.totalDeviceMb, 1);
  const systemPct = Math.min(100, (storageStats.usedBySystemMb / totalQuotaMb) * 100);
  const appPct = Math.min(100 - systemPct, (storageStats.usedByMullahMaxMb / totalQuotaMb) * 100);

  return (
    <div className="w-full px-4 sm:px-8 md:px-12 lg:px-16 xl:px-20 max-w-[2400px] mx-auto py-8 space-y-8">
      {/* Page Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-6 border-b border-white/10">
        <div>
          <h1 className="text-3xl sm:text-4xl font-extrabold text-white font-display tracking-tight">
            My Downloads
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Downloaded .mp4 movies and episodes stored locally for offline playback or device export.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {downloads.length > 0 && (
            confirmClearAll ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    clearAllDownloads();
                    setConfirmClearAll(false);
                  }}
                  className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-rose-600 text-white hover:bg-rose-500 transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Confirm Delete All</span>
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(false)}
                  className="px-3 py-2 rounded-xl text-xs font-semibold text-slate-300 hover:text-white bg-white/5 hover:bg-white/10 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClearAll(true)}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 border border-rose-500/20 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete All</span>
              </button>
            )
          )}
        </div>
      </div>

      {exportNotice && (
        <div className="p-3.5 rounded-2xl bg-rose-500/15 border border-rose-500/40 flex items-center justify-between gap-3 text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{exportNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setExportNotice(null)}
            className="text-rose-300 hover:text-white text-xs font-semibold cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Real Browser Storage Breakdown Widget */}
      <div className="p-6 rounded-3xl bg-[#0E121B] border border-white/10">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
          <div>
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
              Browser Offline Storage
            </span>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="text-2xl font-bold font-mono text-white">
                {formatSizeMb(storageStats.freeSpaceMb)} Free
              </span>
              <span className="text-xs text-slate-400 font-mono">
                of {formatSizeMb(storageStats.totalDeviceMb)} quota
              </span>
            </div>
          </div>

          <div className="flex items-center gap-4 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-rose-600" />
              <span className="text-slate-300">
                MullahMax ({formatSizeMb(storageStats.usedByMullahMaxMb)})
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-slate-600" />
              <span className="text-slate-400">
                Other Browser Data ({formatSizeMb(storageStats.usedBySystemMb)})
              </span>
            </div>
          </div>
        </div>

        {/* Multi-segment Storage Bar */}
        <div className="w-full h-3 bg-white/10 rounded-full overflow-hidden flex">
          <div
            className="bg-slate-600 h-full"
            style={{ width: `${systemPct}%` }}
            title="Other browser site storage"
          />
          <div
            className="bg-rose-600 h-full transition-all duration-500"
            style={{ width: `${appPct}%` }}
            title="MullahMax Offline Vault"
          />
        </div>
      </div>

      {/* Active Downloading Queue */}
      {activeDownloads.length > 0 && (
        <div className="space-y-4">
          <h2 className="text-base font-bold text-white font-display flex items-center gap-2">
            <Download className="w-4 h-4 text-rose-500 animate-bounce" />
            Downloading Queue ({activeDownloads.length})
          </h2>

          <div className="space-y-3">
            {activeDownloads.map((item) => {
              const isError = item.status === 'error';
              const isDownloading = item.status === 'downloading';
              return (
                <div
                  key={item.id}
                  className="p-4 rounded-2xl bg-[#0E121B] border border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    {item.posterUrl ? (
                      <img
                        src={item.posterUrl}
                        alt={item.title}
                        referrerPolicy="no-referrer"
                        className="w-12 h-16 object-cover rounded-lg shrink-0"
                      />
                    ) : null}
                    <div className="min-w-0">
                      <h3 className="text-sm font-bold text-white truncate">
                        {item.title}
                        {item.episodeTitle && ` — Ep: ${item.episodeTitle}`}
                      </h3>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 mt-1">
                        <span className="font-mono uppercase text-rose-400 font-bold">
                          {item.quality}
                        </span>
                        <span>·</span>
                        <span className="font-mono">
                          {formatBytesProgress(item.downloadedBytes, item.totalBytes, item.sizeMb)}
                        </span>
                        <span>·</span>
                        {isError ? (
                          <span className="text-rose-400 font-semibold">Failed</span>
                        ) : (
                          <span className="text-amber-400 font-semibold">
                            {isDownloading ? 'Downloading' : 'Paused'} ({item.progress}%)
                          </span>
                        )}
                      </div>

                      {isError && item.errorMessage ? (
                        <p className="text-[11px] text-rose-300 mt-1.5 line-clamp-2">
                          {item.errorMessage}
                        </p>
                      ) : (
                        <div className="w-48 sm:w-64 h-1.5 bg-white/10 rounded-full mt-2 overflow-hidden">
                          <div
                            className="h-full bg-rose-600 transition-all duration-300"
                            style={{ width: `${item.progress}%` }}
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                    {isDownloading ? (
                      <button
                        onClick={() => pauseDownload(item.id)}
                        className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-slate-200 transition-colors cursor-pointer"
                        title="Pause download"
                      >
                        <Pause className="w-4 h-4" />
                      </button>
                    ) : (
                      <button
                        onClick={() => resumeDownload(item.id)}
                        className="p-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white transition-colors cursor-pointer"
                        title={isError ? 'Retry download' : 'Resume download'}
                      >
                        {isError ? (
                          <RotateCcw className="w-4 h-4" />
                        ) : (
                          <Play className="w-4 h-4 fill-current" />
                        )}
                      </button>
                    )}
                    <button
                      onClick={() => removeDownload(item.id)}
                      className="p-2 rounded-lg bg-white/5 hover:bg-rose-600/20 text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                      title="Cancel & delete download"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Completed Downloads */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-white font-display flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            Downloaded Titles ({completedDownloads.length})
          </h2>
        </div>

        {completedDownloads.length === 0 ? (
          <div className="text-center py-16 px-4 rounded-3xl bg-[#0E121B] border border-white/5 space-y-4">
            <div className="w-16 h-16 rounded-2xl bg-rose-600/20 text-rose-400 flex items-center justify-center mx-auto">
              <HardDrive className="w-8 h-8" />
            </div>
            <h3 className="text-lg font-bold text-white font-display">Your Downloads Are Empty</h3>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              Download any movie or episode with a live stream to save real .mp4 video locally for offline playback and export.
            </p>
            <button
              onClick={onExploreCatalog}
              className="px-6 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-all shadow-lg cursor-pointer"
            >
              Browse Streaming Catalog
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {completedDownloads.map((item) => {
              const displaySizeMb =
                item.downloadedBytes && item.downloadedBytes > 0
                  ? item.downloadedBytes / (1024 * 1024)
                  : item.sizeMb;
              return (
                <div
                  key={item.id}
                  className="group relative p-4 rounded-2xl bg-[#0E121B] hover:bg-[#131824] border border-white/10 transition-all flex items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="relative w-16 h-22 rounded-xl overflow-hidden shrink-0 border border-white/10 bg-slate-900">
                      {item.posterUrl ? (
                        <img
                          src={item.posterUrl}
                          alt={item.title}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                        />
                      ) : null}
                      <button
                        onClick={() => handlePlay(item)}
                        className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center text-white transition-opacity cursor-pointer"
                      >
                        <Play className="w-6 h-6 fill-current" />
                      </button>
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-[10px] px-2 py-0.5 rounded font-mono font-bold bg-white/10 text-white">
                          {item.quality.toUpperCase()}
                        </span>
                        <span className="text-[11px] text-emerald-400 font-semibold flex items-center gap-1">
                          <CheckCircle2 className="w-3 h-3" />
                          Offline Ready
                        </span>
                      </div>

                      <h3 className="text-sm font-bold text-white truncate">{item.title}</h3>

                      {item.episodeTitle && (
                        <p className="text-xs text-slate-400 truncate">
                          S{item.seasonNumber}:E{item.episodeNumber} · {item.episodeTitle}
                        </p>
                      )}

                      <div className="flex items-center gap-2 text-xs text-slate-400 mt-1">
                        <span className="font-mono">{formatSizeMb(displaySizeMb)}</span>
                        <span>·</span>
                        <span className="truncate">{item.audioTrack}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => handlePlay(item)}
                      className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white text-slate-950 hover:bg-slate-200 text-xs font-bold transition-all cursor-pointer shadow-md"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      <span>Watch</span>
                    </button>

                    <button
                      onClick={() => handleSaveToDevice(item)}
                      className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-rose-300 hover:text-white transition-colors cursor-pointer"
                      title="Save .mp4 file to device Downloads"
                    >
                      <ArrowDownToLine className="w-4 h-4" />
                    </button>

                    <button
                      onClick={() => removeDownload(item.id)}
                      className="p-2 rounded-xl text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                      title="Delete downloaded file"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
