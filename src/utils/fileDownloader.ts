/**
 * Genuine per-title video file downloader.
 * GUARANTEES:
 * 1. NEVER substitutes a fake/static sample MP4 clip for any chosen movie.
 * 2. Validates direct .mp4 / .m3u8 streams before triggering download or offline capture.
 * 3. Routes remote HTTP(S) direct & HLS streams (with Referer & target quality) through /api/download-stream.
 */

export interface DownloadResult {
  ok: boolean;
  error?: string;
  mode?: 'hls' | 'direct';
  contentLength?: number;
}

export function isDirectStreamUrl(url?: string): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (
    !trimmed ||
    trimmed.includes('offline_media_sample.mp4') ||
    trimmed.includes('googleapis.com') ||
    trimmed.includes('commondatastorage') ||
    trimmed.includes('storage.google')
  ) {
    return false;
  }
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('/api/stream-proxy') ||
    trimmed.startsWith('/api/jellyfin-stream/')
  );
}

export function triggerAnchorDownload(href: string, safeFilename: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = safeFilename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export function buildSafeMp4Filename(filename: string): string {
  const baseName = filename.replace(/\.mp4$/i, '').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${baseName || 'MullahMax_Video'}.mp4`;
}

export function exportBlobToDevice(blob: Blob, filename: string): void {
  const safeFilename = buildSafeMp4Filename(filename);
  const blobUrl = URL.createObjectURL(blob);
  triggerAnchorDownload(blobUrl, safeFilename);
  window.setTimeout(() => {
    URL.revokeObjectURL(blobUrl);
  }, 60_000);
}

export function buildDownloadStreamUrl(
  streamUrl: string,
  filename: string,
  options?: { referer?: string; quality?: string; checkOnly?: boolean }
): string {
  const params = new URLSearchParams({
    url: streamUrl.trim(),
    filename: buildSafeMp4Filename(filename),
  });
  if (options?.referer && options.referer.trim()) {
    params.set('ref', options.referer.trim());
  }
  if (options?.quality && options.quality.trim()) {
    params.set('quality', options.quality.trim());
  }
  if (options?.checkOnly) {
    params.set('check', '1');
  }
  return `/api/download-stream?${params.toString()}`;
}

export async function checkDownloadableStream(
  url: string,
  filename: string,
  referer?: string
): Promise<DownloadResult> {
  if (!isDirectStreamUrl(url)) {
    return {
      ok: false,
      error: 'No direct .mp4 or .m3u8 stream link is attached to this title yet.',
    };
  }

  const trimmed = url.trim();
  if (trimmed.startsWith('blob:')) {
    return { ok: true, mode: 'direct' };
  }

  const checkEndpoint = buildDownloadStreamUrl(trimmed, filename, {
    referer,
    checkOnly: true,
  });

  try {
    const checkRes = await fetch(checkEndpoint);
    if (!checkRes.ok) {
      let errMsg = `Stream check failed (HTTP ${checkRes.status}).`;
      try {
        const body = (await checkRes.json()) as { error?: string };
        if (body.error) errMsg = body.error;
      } catch {}
      return { ok: false, error: errMsg };
    }
    const info = (await checkRes.json().catch(() => ({}))) as {
      mode?: 'hls' | 'direct';
      contentLength?: number;
    };
    return {
      ok: true,
      mode: info.mode,
      contentLength: info.contentLength,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error checking stream.',
    };
  }
}

export async function downloadVideoFile(
  url: string,
  filename: string,
  options?: { referer?: string; quality?: string }
): Promise<DownloadResult> {
  const safeFilename = buildSafeMp4Filename(filename);

  if (!isDirectStreamUrl(url)) {
    return {
      ok: false,
      error: 'No direct .mp4 or .m3u8 stream link is attached to this title yet.',
    };
  }

  const trimmed = url.trim();
  if (trimmed.startsWith('blob:')) {
    triggerAnchorDownload(trimmed, safeFilename);
    return { ok: true };
  }

  const check = await checkDownloadableStream(trimmed, safeFilename, options?.referer);
  if (!check.ok) {
    return check;
  }

  const downloadEndpoint = buildDownloadStreamUrl(trimmed, safeFilename, {
    referer: options?.referer,
    quality: options?.quality,
  });
  triggerAnchorDownload(downloadEndpoint, safeFilename);
  return { ok: true, mode: check.mode, contentLength: check.contentLength };
}
