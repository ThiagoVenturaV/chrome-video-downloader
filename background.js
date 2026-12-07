const OFFSCREEN_PATH = 'offscreen.html';

const RESTRICTED_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'googlevideo.com',
  'netflix.com',
  'disneyplus.com',
  'primevideo.com',
  'max.com',
  'hbomax.com',
  'globoplay.globo.com',
  'starplus.com',
  'apple.com',
  'twitch.tv'
];

const INTERNAL_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'edge://',
  'about:',
  'https://chrome.google.com/webstore',
  'https://chromewebstore.google.com'
];

const VIDEO_CONTENT_TYPES = new Map([
  ['video/mp4', 'MP4'],
  ['video/webm', 'WEBM'],
  ['video/ogg', 'OGG'],
  ['video/quicktime', 'MOV'],
  ['video/x-m4v', 'M4V']
]);

const HLS_CONTENT_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl'
]);

const STREAM_SEGMENT_EXTENSIONS = ['.m4s', '.ts', '.mpd'];

// tabId -> Map<url, videoInfo>
const tabVideos = new Map();
// url -> parsed HLS playlist metadata
const hlsInfoCache = new Map();
// url -> { completed, total }
const activeHlsJobs = new Map();
// downloadId -> blobUrl
const pendingDownloads = new Map();

function isInternalUrl(url) {
  if (!url) return true;
  return INTERNAL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function isHttpUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function getHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isRestrictedDomain(url) {
  const host = getHostname(url);
  if (!host) return false;
  return RESTRICTED_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`)
  );
}

function isStreamSegmentUrl(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return STREAM_SEGMENT_EXTENSIONS.some((ext) => pathname.endsWith(ext));
  } catch {
    return false;
  }
}

function isHlsUrl(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith('.m3u8');
  } catch {
    return false;
  }
}

function inferFormatFromUrl(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.m3u8')) return 'HLS';
    if (pathname.endsWith('.mp4') || pathname.endsWith('.m4v')) return 'MP4';
    if (pathname.endsWith('.webm')) return 'WEBM';
    if (pathname.endsWith('.ogg') || pathname.endsWith('.ogv')) return 'OGG';
    if (pathname.endsWith('.mov')) return 'MOV';
  } catch {
    // Ignorar URL inválida
  }
  return 'VIDEO';
}

function formatToExtension(format) {
  switch ((format || '').toUpperCase()) {
    case 'MP4':
    case 'M4V':
      return 'mp4';
    case 'WEBM':
      return 'webm';
    case 'OGG':
      return 'ogg';
    case 'MOV':
      return 'mov';
    case 'HLS':
      return 'ts';
    default:
      return 'mp4';
  }
}

function formatShortUrlPath(url) {
  try {
    const pathname = decodeURIComponent(new URL(url).pathname || '');
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length === 0) return url;
    if (parts.length === 1) return parts[0];
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  } catch {
    return url;
  }
}

function inferQualityFromUrl(url) {
  try {
    const lower = url.toLowerCase();
    const resMatch = lower.match(/(?:^|[^0-9])(2160|1440|1080|720|480|360|240)p?(?:[^0-9]|$)/);
    if (resMatch && resMatch[1]) {
      return `${resMatch[1]}p`;
    }
    if (/\/audio[_/-]|audio\.m3u8/.test(lower)) {
      return 'Áudio';
    }
  } catch {
    // Ignorar
  }
  return null;
}

function sanitizeFilenameBase(name) {
  const clean = (name || 'video')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return clean || 'video';
}

function extractFilenameFromUrl(url, fallbackTitle, format, qualityLabel) {
  const ext = formatToExtension(format);
  const genericNames = new Set([
    'video',
    'media',
    'stream',
    'master',
    'playlist',
    'index',
    'chunklist',
    'manifest'
  ]);

  try {
    const pathname = new URL(url).pathname;
    const rawSegment = decodeURIComponent(pathname.split('/').pop() || '');
    if (rawSegment && /\.(mp4|webm|ogg|ogv|mov|m4v)$/i.test(rawSegment)) {
      const dotIdx = rawSegment.lastIndexOf('.');
      const rawBase = rawSegment.slice(0, dotIdx);
      const rawExt = rawSegment.slice(dotIdx + 1).toLowerCase();
      if (!genericNames.has(rawBase.toLowerCase())) {
        return `${sanitizeFilenameBase(rawBase)}.${rawExt}`;
      }
      return `${sanitizeFilenameBase(fallbackTitle)}.${rawExt}`;
    }
  } catch {
    // Usar fallback abaixo
  }

  const base = sanitizeFilenameBase(fallbackTitle);
  const qualitySuffix =
    qualityLabel && qualityLabel !== 'Áudio'
      ? `-${sanitizeFilenameBase(qualityLabel)}`
      : qualityLabel === 'Áudio'
      ? '-audio'
      : '';
  return `${base}${qualitySuffix}.${ext}`;
}

function isEncryptedHlsText(text) {
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('#EXT-X-SESSION-KEY')) {
      return true;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const methodMatch = line.match(/METHOD=([^,\s]+)/i);
      const method = methodMatch ? methodMatch[1].toUpperCase() : '';
      if (method !== 'NONE') {
        return true;
      }
    }
  }
  return false;
}

function parseMasterVariants(masterText, masterUrl) {
  const lines = masterText.split(/\r?\n/).map((l) => l.trim());
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) {
      continue;
    }

    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;

    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const width = resMatch ? parseInt(resMatch[1], 10) : null;
    const height = resMatch ? parseInt(resMatch[2], 10) : null;

    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next || next.startsWith('#')) {
        continue;
      }

      const resolvedUrl = new URL(next, masterUrl).href;
      const qualityLabel = height
        ? `${height}p`
        : inferQualityFromUrl(resolvedUrl);

      variants.push({
        url: resolvedUrl,
        width,
        height,
        bandwidth: bandwidth > 0 ? bandwidth : null,
        qualityLabel
      });
      break;
    }
  }

  variants.sort((a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });

  return variants;
}

function sumExtInfDuration(mediaText) {
  let total = 0;
  const regex = /#EXTINF:([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  while ((match = regex.exec(mediaText)) !== null) {
    const val = parseFloat(match[1]);
    if (Number.isFinite(val)) {
      total += val;
    }
  }
  return total > 0 ? Math.round(total) : null;
}

async function inspectHlsPlaylist(url) {
  if (hlsInfoCache.has(url)) {
    return hlsInfoCache.get(url);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      return { type: 'unknown', encrypted: false };
    }

    const text = await res.text();
    const finalUrl = res.url || url;

    if (isEncryptedHlsText(text)) {
      const info = { type: 'encrypted', encrypted: true };
      hlsInfoCache.set(url, info);
      return info;
    }

    if (text.includes('#EXT-X-STREAM-INF')) {
      const variants = parseMasterVariants(text, finalUrl);
      const info = { type: 'master', encrypted: false, variants };
      hlsInfoCache.set(url, info);
      return info;
    }

    const duration = sumExtInfDuration(text);
    const info = { type: 'media', encrypted: false, duration };
    hlsInfoCache.set(url, info);
    return info;
  } catch {
    return { type: 'unknown', encrypted: false };
  } finally {
    clearTimeout(timer);
  }
}

async function updateTabBadge(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const videosMap = tabVideos.get(tabId);
  const count = videosMap ? videosMap.size : 0;

  try {
    await chrome.action.setBadgeText({
      tabId,
      text: count > 0 ? String(count) : ''
    });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({
        tabId,
        color: '#2563eb'
      });
    }
  } catch {
    // Aba pode ter sido fechada
  }
}

function upsertTabVideo(tabId, info) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  if (!isHttpUrl(info.url) || isRestrictedDomain(info.url) || isStreamSegmentUrl(info.url)) {
    return;
  }

  let map = tabVideos.get(tabId);
  if (!map) {
    map = new Map();
    tabVideos.set(tabId, map);
  }

  const existing = map.get(info.url) || {};
  const format = info.format || existing.format || inferFormatFromUrl(info.url);
  const isHls = Boolean(info.isHls ?? existing.isHls ?? format === 'HLS');

  map.set(info.url, {
    url: info.url,
    format,
    isHls,
    sizeBytes: info.sizeBytes ?? existing.sizeBytes ?? null,
    width: info.width ?? existing.width ?? null,
    height: info.height ?? existing.height ?? null,
    duration: info.duration ?? existing.duration ?? null,
    source: info.source || existing.source || 'network'
  });
}

async function hasOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl]
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['BLOBS'],
    justification: 'Montar Blob local para download de playlists HLS (.m3u8) não criptografadas.'
  });
}

async function closeOffscreenIfIdle() {
  if (pendingDownloads.size > 0 || activeHlsJobs.size > 0) {
    return;
  }

  if (!(await hasOffscreenDocument())) {
    return;
  }

  try {
    const state = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'GET_OFFSCREEN_STATE'
    });
    if (!state || state.activeCount === 0) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Documento offscreen pode já ter sido fechado
  }
}

async function revokeBlobUrl(blobUrl) {
  if (!blobUrl) return;
  if (await hasOffscreenDocument()) {
    try {
      await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'REVOKE_BLOB_URL',
        blobUrl
      });
    } catch {
      // Ignorar se o documento já não existir
    }
  }
}

function notifyPopup(payload) {
  chrome.runtime
    .sendMessage({
      target: 'popup',
      ...payload
    })
    .catch(() => {});
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (!isHttpUrl(details.url) || isRestrictedDomain(details.url) || isStreamSegmentUrl(details.url)) {
      return;
    }

    const headers = details.responseHeaders || [];
    let matchedFormat = null;
    let isHls = isHlsUrl(details.url);
    let sizeBytes = null;

    for (const header of headers) {
      const name = (header.name || '').toLowerCase();
      const value = (header.value || '').toLowerCase();

      if (name === 'content-type') {
        const mime = value.split(';')[0].trim();
        if (VIDEO_CONTENT_TYPES.has(mime)) {
          matchedFormat = VIDEO_CONTENT_TYPES.get(mime);
        } else if (HLS_CONTENT_TYPES.has(mime)) {
          matchedFormat = 'HLS';
          isHls = true;
        }
      } else if (name === 'content-length') {
        const parsed = parseInt(value, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          sizeBytes = parsed;
        }
      }
    }

    if (!matchedFormat && isHls) {
      matchedFormat = 'HLS';
    }

    if (!matchedFormat) {
      return;
    }

    upsertTabVideo(details.tabId, {
      url: details.url,
      format: matchedFormat,
      isHls,
      sizeBytes: isHls ? null : sizeBytes,
      source: 'network'
    });
    updateTabBadge(details.tabId);
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabVideos.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    tabVideos.delete(tabId);
    updateTabBadge(tabId);
  }
});

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!pendingDownloads.has(delta.id)) {
    return;
  }

  if (
    delta.state &&
    (delta.state.current === 'complete' || delta.state.current === 'interrupted')
  ) {
    const blobUrl = pendingDownloads.get(delta.id);
    pendingDownloads.delete(delta.id);
    await revokeBlobUrl(blobUrl);
    await closeOffscreenIfIdle();
  }
});

async function scanTabDom(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const cleanText = (val) =>
          typeof val === 'string' ? val.replace(/\s+/g, ' ').trim() : '';

        function extractPageVideoTitle(videos) {
          // 1. Atributos diretos nos elementos <video>
          for (const video of videos) {
            const candidates = [
              video.getAttribute('title'),
              video.getAttribute('aria-label'),
              video.dataset ? video.dataset.title : ''
            ];
            for (const c of candidates) {
              const t = cleanText(c);
              if (t && t.length >= 2 && t.length <= 140) {
                return t;
              }
            }
          }

          // 2. JSON-LD VideoObject
          const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
          for (const script of ldScripts) {
            try {
              const data = JSON.parse(script.textContent || '');
              const items = Array.isArray(data) ? data : [data];
              for (const item of items) {
                if (item && (item['@type'] === 'VideoObject' || item['@type']?.includes?.('VideoObject'))) {
                  const t = cleanText(item.name || item.headline);
                  if (t && t.length >= 2 && t.length <= 140) {
                    return t;
                  }
                }
              }
            } catch {
              // Ignorar JSON-LD malformado
            }
          }

          // 3. Meta tags de título
          const metaSelectors = [
            'meta[property="og:title"]',
            'meta[name="twitter:title"]',
            'meta[itemprop="name"]'
          ];
          for (const sel of metaSelectors) {
            const el = document.querySelector(sel);
            const t = cleanText(el ? el.getAttribute('content') : '');
            if (t && t.length >= 2 && t.length <= 140) {
              return t;
            }
          }

          // 4. Primeiro <h1> visível
          const h1s = document.querySelectorAll('h1');
          for (const h1 of h1s) {
            const rect = h1.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            const t = cleanText(h1.textContent);
            if (t && t.length >= 2 && t.length <= 140) {
              return t;
            }
          }

          return null;
        }

        const found = [];
        let hasBlobVideos = false;
        const videos = document.querySelectorAll('video');
        const pageVideoTitle = extractPageVideoTitle(videos);

        for (const video of videos) {
          const width = video.videoWidth || null;
          const height = video.videoHeight || null;
          const duration =
            Number.isFinite(video.duration) && video.duration > 0
              ? video.duration
              : null;

          const candidates = [];
          if (video.currentSrc) candidates.push(video.currentSrc);
          if (video.src) candidates.push(video.src);

          const sources = video.querySelectorAll('source');
          for (const source of sources) {
            if (source.src) candidates.push(source.src);
          }

          for (const rawUrl of candidates) {
            if (rawUrl.startsWith('blob:')) {
              hasBlobVideos = true;
              continue;
            }
            if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
              found.push({
                url: rawUrl,
                width,
                height,
                duration
              });
            }
          }
        }

        return { found, hasBlobVideos, pageVideoTitle };
      }
    });

    if (results && results[0] && results[0].result) {
      return results[0].result;
    }
  } catch {
    // Algumas abas podem bloquear script injection; retornar resultado vazio
  }

  return { found: [], hasBlobVideos: false, pageVideoTitle: null };
}

async function handleGetVideos() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab || !tab.id) {
    return { ok: false, error: 'Nenhuma aba ativa encontrada.' };
  }

  if (isInternalUrl(tab.url)) {
    return {
      ok: true,
      restricted: true,
      reason: 'Páginas internas do navegador não possuem vídeos baixáveis.',
      videos: [],
      hasBlobVideos: false,
      tabTitle: tab.title || 'video'
    };
  }

  if (isRestrictedDomain(tab.url)) {
    return {
      ok: true,
      restricted: true,
      reason:
        'Este site possui restrições de política/DRM e não é suportado por esta extensão.',
      videos: [],
      hasBlobVideos: false,
      tabTitle: tab.title || 'video'
    };
  }

  const domScan = await scanTabDom(tab.id);
  const videoTitle = domScan.pageVideoTitle || tab.title || 'video';

  for (const item of domScan.found) {
    upsertTabVideo(tab.id, {
      url: item.url,
      format: inferFormatFromUrl(item.url),
      width: item.width,
      height: item.height,
      duration: item.duration,
      source: 'dom'
    });
  }

  await updateTabBadge(tab.id);

  const videosMap = tabVideos.get(tab.id);
  const rawVideos = videosMap ? Array.from(videosMap.values()) : [];

  // Inspecionar playlists HLS em paralelo
  const hlsItems = rawVideos.filter((v) => v.isHls);
  const hlsInspections = new Map();
  if (hlsItems.length > 0) {
    const inspected = await Promise.all(
      hlsItems.map(async (item) => [item.url, await inspectHlsPlaylist(item.url)])
    );
    for (const [u, info] of inspected) {
      hlsInspections.set(u, info);
    }
  }

  const finalByUrl = new Map();
  const masterGroups = [];

  // 1. Expandir Master Playlists primeiro (têm metadados completos de resolução e bitrate)
  for (const v of rawVideos) {
    if (!v.isHls) continue;
    const info = hlsInspections.get(v.url);
    if (info && info.type === 'master' && info.variants.length > 0) {
      const groupUrls = [];
      for (const variant of info.variants) {
        if (isRestrictedDomain(variant.url)) continue;
        groupUrls.push(variant.url);
        finalByUrl.set(variant.url, {
          url: variant.url,
          format: 'HLS',
          isHls: true,
          encrypted: false,
          width: variant.width,
          height: variant.height,
          bandwidth: variant.bandwidth,
          qualityLabel: variant.qualityLabel,
          duration: null,
          sizeBytes: null,
          displayTitle: videoTitle,
          shortPath: formatShortUrlPath(variant.url),
          suggestedFilename: extractFilenameFromUrl(
            variant.url,
            videoTitle,
            'HLS',
            variant.qualityLabel
          ),
          hlsProgress: activeHlsJobs.get(variant.url) || null
        });
      }
      if (groupUrls.length > 0) {
        masterGroups.push(groupUrls);
      }
    }
  }

  // 2. Adicionar Media Playlists avulsas e vídeos diretos (sem duplicar variantes já listadas)
  for (const v of rawVideos) {
    if (v.isHls) {
      const info = hlsInspections.get(v.url);
      if (info && info.type === 'master' && info.variants.length > 0) {
        continue; // Já expandido acima
      }

      const existing = finalByUrl.get(v.url);
      const duration = info && info.type === 'media' ? info.duration : v.duration;
      const encrypted = Boolean(info && info.encrypted);

      if (existing) {
        if (duration && !existing.duration) {
          existing.duration = duration;
        }
        if (duration) {
          for (const groupUrls of masterGroups) {
            if (groupUrls.includes(v.url)) {
              for (const siblingUrl of groupUrls) {
                const sibling = finalByUrl.get(siblingUrl);
                if (sibling && !sibling.duration) {
                  sibling.duration = duration;
                }
              }
            }
          }
        }
        if (encrypted) {
          existing.encrypted = true;
        }
        continue;
      }

      const qualityLabel =
        (v.height ? `${v.height}p` : null) || inferQualityFromUrl(v.url);

      finalByUrl.set(v.url, {
        ...v,
        encrypted,
        duration,
        qualityLabel,
        displayTitle: videoTitle,
        shortPath: formatShortUrlPath(v.url),
        suggestedFilename: extractFilenameFromUrl(
          v.url,
          videoTitle,
          'HLS',
          qualityLabel
        ),
        hlsProgress: activeHlsJobs.get(v.url) || null
      });
    } else {
      const qualityLabel = v.height ? `${v.height}p` : inferQualityFromUrl(v.url);
      finalByUrl.set(v.url, {
        ...v,
        encrypted: false,
        qualityLabel,
        displayTitle: videoTitle,
        shortPath: formatShortUrlPath(v.url),
        suggestedFilename: extractFilenameFromUrl(
          v.url,
          videoTitle,
          v.format,
          qualityLabel
        ),
        hlsProgress: null
      });
    }
  }

  const videos = Array.from(finalByUrl.values()).sort((a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });

  return {
    ok: true,
    restricted: false,
    videos,
    hasBlobVideos: domScan.hasBlobVideos,
    tabTitle: videoTitle
  };
}

async function handleDownloadVideo(url, filename, isHls) {
  if (!isHttpUrl(url)) {
    return { ok: false, error: 'URL de vídeo inválida para download.' };
  }

  if (isRestrictedDomain(url) || isStreamSegmentUrl(url)) {
    return {
      ok: false,
      error: 'Este recurso é protegido ou pertence a um domínio restrito.'
    };
  }

  if (isHls || isHlsUrl(url)) {
    if (activeHlsJobs.has(url)) {
      return { ok: false, error: 'Este vídeo HLS já está sendo baixado.' };
    }

    await ensureOffscreenDocument();
    activeHlsJobs.set(url, { completed: 0, total: 0 });

    const filenameBase = sanitizeFilenameBase(
      (filename || 'video').replace(/\.(mp4|ts|m3u8)$/i, '')
    );

    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'DOWNLOAD_HLS',
      url,
      filenameBase
    });

    if (!res || !res.ok) {
      activeHlsJobs.delete(url);
      await closeOffscreenIfIdle();
      return res || { ok: false, error: 'Falha ao iniciar download HLS.' };
    }

    return { ok: true, startedHls: true };
  }

  const safeFilename =
    filename || extractFilenameFromUrl(url, 'video', inferFormatFromUrl(url));

  const downloadId = await chrome.downloads.download({
    url,
    filename: safeFilename,
    saveAs: true
  });

  return { ok: true, downloadId };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'background') {
    return false;
  }

  (async () => {
    switch (message.type) {
      case 'GET_VIDEOS':
        return await handleGetVideos();

      case 'DOWNLOAD_VIDEO':
        return await handleDownloadVideo(
          message.url,
          message.filename,
          Boolean(message.isHls)
        );

      case 'HLS_PROGRESS': {
        activeHlsJobs.set(message.url, {
          completed: message.completed,
          total: message.total
        });
        notifyPopup({
          type: 'HLS_PROGRESS',
          url: message.url,
          completed: message.completed,
          total: message.total
        });
        return { ok: true };
      }

      case 'HLS_COMPLETE': {
        activeHlsJobs.delete(message.url);
        try {
          const downloadId = await chrome.downloads.download({
            url: message.blobUrl,
            filename: message.filename,
            saveAs: true
          });
          if (typeof downloadId === 'number') {
            pendingDownloads.set(downloadId, message.blobUrl);
          } else {
            await revokeBlobUrl(message.blobUrl);
            await closeOffscreenIfIdle();
          }
          notifyPopup({ type: 'HLS_COMPLETE', url: message.url });
          return { ok: true };
        } catch (err) {
          await revokeBlobUrl(message.blobUrl);
          await closeOffscreenIfIdle();
          notifyPopup({
            type: 'HLS_ERROR',
            url: message.url,
            error: err?.message || 'Erro ao salvar vídeo HLS.'
          });
          return { ok: false, error: err?.message || String(err) };
        }
      }

      case 'HLS_ERROR': {
        activeHlsJobs.delete(message.url);
        notifyPopup({
          type: 'HLS_ERROR',
          url: message.url,
          error: message.error
        });
        await closeOffscreenIfIdle();
        return { ok: true };
      }

      default:
        return { ok: false, error: 'Comando desconhecido.' };
    }
  })()
    .then(sendResponse)
    .catch((err) => {
      sendResponse({ ok: false, error: err?.message || String(err) });
    });

  return true;
});
