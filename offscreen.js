const activeJobs = new Set();

function isEncryptedPlaylist(text) {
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

function selectBestVariantUrl(masterText, masterUrl) {
  const lines = masterText.split(/\r?\n/).map((l) => l.trim());
  let bestBandwidth = -1;
  let bestUrl = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) {
      continue;
    }

    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;

    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next || next.startsWith('#')) {
        continue;
      }
      const resolved = new URL(next, masterUrl).href;
      if (bandwidth > bestBandwidth) {
        bestBandwidth = bandwidth;
        bestUrl = resolved;
      }
      break;
    }
  }

  return bestUrl;
}

function parseMediaPlaylist(text, mediaUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const segments = [];
  let isFmp4 = false;

  for (const line of lines) {
    if (!line) continue;

    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch && uriMatch[1]) {
        segments.push(new URL(uriMatch[1], mediaUrl).href);
        isFmp4 = true;
      }
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    segments.push(new URL(line, mediaUrl).href);
  }

  return { segments, isFmp4 };
}

async function fetchSegmentsWithConcurrency(segmentUrls, concurrency, onProgress) {
  const total = segmentUrls.length;
  const buffers = new Array(total);
  let nextIndex = 0;
  let completed = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= total) {
        return;
      }

      const res = await fetch(segmentUrls[idx]);
      if (!res.ok) {
        throw new Error(`Falha ao baixar segmento ${idx + 1}/${total} (HTTP ${res.status}).`);
      }

      buffers[idx] = await res.arrayBuffer();
      completed++;
      onProgress(completed, total);
    }
  }

  const workerCount = Math.min(concurrency, total);
  const workers = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return buffers;
}

async function runHlsDownload(url, filenameBase) {
  activeJobs.add(url);

  try {
    const playlistRes = await fetch(url);
    if (!playlistRes.ok) {
      throw new Error(`Erro ao carregar playlist (HTTP ${playlistRes.status}).`);
    }

    let playlistText = await playlistRes.text();
    let mediaUrl = playlistRes.url || url;

    if (isEncryptedPlaylist(playlistText)) {
      throw new Error(
        'Esta playlist HLS é criptografada ou protegida por DRM e não pode ser baixada.'
      );
    }

    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      const variantUrl = selectBestVariantUrl(playlistText, mediaUrl);
      if (!variantUrl) {
        throw new Error('Nenhuma variante de vídeo válida encontrada na playlist.');
      }

      const variantRes = await fetch(variantUrl);
      if (!variantRes.ok) {
        throw new Error(`Erro ao carregar variante HLS (HTTP ${variantRes.status}).`);
      }

      playlistText = await variantRes.text();
      mediaUrl = variantRes.url || variantUrl;

      if (isEncryptedPlaylist(playlistText)) {
        throw new Error(
          'Esta playlist HLS é criptografada ou protegida por DRM e não pode ser baixada.'
        );
      }
    }

    const { segments, isFmp4 } = parseMediaPlaylist(playlistText, mediaUrl);
    if (segments.length === 0) {
      throw new Error('Nenhum segmento de vídeo encontrado na playlist HLS.');
    }

    let lastSent = 0;
    const buffers = await fetchSegmentsWithConcurrency(
      segments,
      4,
      (completed, total) => {
        if (completed === total || completed - lastSent >= 2 || completed === 1) {
          lastSent = completed;
          chrome.runtime
            .sendMessage({
              target: 'background',
              type: 'HLS_PROGRESS',
              url,
              completed,
              total
            })
            .catch(() => {});
        }
      }
    );

    const mimeType = isFmp4 ? 'video/mp4' : 'video/mp2t';
    const ext = isFmp4 ? 'mp4' : 'ts';
    const blob = new Blob(buffers, { type: mimeType });
    const blobUrl = URL.createObjectURL(blob);
    const safeBase = (filenameBase || 'video').replace(/\.(mp4|ts|m3u8)$/i, '');
    const filename = `${safeBase}.${ext}`;

    await chrome.runtime.sendMessage({
      target: 'background',
      type: 'HLS_COMPLETE',
      url,
      blobUrl,
      filename
    });
  } catch (err) {
    await chrome.runtime
      .sendMessage({
        target: 'background',
        type: 'HLS_ERROR',
        url,
        error: err?.message || String(err)
      })
      .catch(() => {});
  } finally {
    activeJobs.delete(url);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') {
    return false;
  }

  switch (message.type) {
    case 'DOWNLOAD_HLS': {
      if (activeJobs.has(message.url)) {
        sendResponse({ ok: false, error: 'Este vídeo HLS já está sendo baixado.' });
        return false;
      }
      // Inicia em segundo plano e responde imediatamente
      runHlsDownload(message.url, message.filenameBase);
      sendResponse({ ok: true });
      return false;
    }

    case 'REVOKE_BLOB_URL': {
      if (message.blobUrl) {
        URL.revokeObjectURL(message.blobUrl);
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'GET_OFFSCREEN_STATE': {
      sendResponse({ activeCount: activeJobs.size });
      return false;
    }

    default:
      sendResponse({ ok: false, error: 'Comando offscreen desconhecido.' });
      return false;
  }
});
