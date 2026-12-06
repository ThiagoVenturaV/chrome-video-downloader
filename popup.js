const refreshBtn = document.getElementById('refreshBtn');
const statusBanner = document.getElementById('statusBanner');
const videoList = document.getElementById('videoList');
const emptyState = document.getElementById('emptyState');
const blobNotice = document.getElementById('blobNotice');

// url -> downloadBtn
const downloadButtonsByUrl = new Map();

function showBanner(text, isInfo = false) {
  if (!text) {
    statusBanner.textContent = '';
    statusBanner.classList.add('hidden');
    statusBanner.classList.remove('info');
    return;
  }
  statusBanner.textContent = text;
  statusBanner.classList.toggle('info', isInfo);
  statusBanner.classList.remove('hidden');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    return `${mb.toFixed(1)} MB`;
  }
  const kb = bytes / 1024;
  return `${kb.toFixed(0)} KB`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return null;
  if (bps >= 1000000) {
    return `${(bps / 1000000).toFixed(1)} Mbps`;
  }
  return `${Math.round(bps / 1000)} kbps`;
}

function applyHlsProgressToButton(btn, completed, total) {
  if (!btn) return;
  btn.disabled = true;
  btn.textContent =
    total > 0 ? `Baixando ${completed}/${total}...` : 'Carregando playlist...';
}

function createVideoCard(video) {
  const card = document.createElement('article');
  card.className = 'video-card';

  const title = document.createElement('div');
  title.className = 'video-title';
  title.textContent = video.displayTitle || video.suggestedFilename || 'video.mp4';
  title.title = video.url;

  const pathEl = document.createElement('div');
  pathEl.className = 'video-path';
  pathEl.textContent = video.shortPath || video.suggestedFilename || '';
  pathEl.title = video.url;

  const meta = document.createElement('div');
  meta.className = 'video-meta';

  const formatTag = document.createElement('span');
  formatTag.className = video.isHls ? 'tag tag-hls' : 'tag';
  formatTag.textContent = video.format || 'VIDEO';
  meta.appendChild(formatTag);

  if (video.qualityLabel) {
    const qualityTag = document.createElement('span');
    qualityTag.className = 'tag tag-quality';
    qualityTag.textContent = video.qualityLabel;
    meta.appendChild(qualityTag);
  }

  if (video.encrypted) {
    const encTag = document.createElement('span');
    encTag.className = 'tag tag-encrypted';
    encTag.textContent = 'DRM / Criptografado';
    meta.appendChild(encTag);
  }

  if (video.width && video.height) {
    const resSpan = document.createElement('span');
    resSpan.textContent = `${video.width}x${video.height}`;
    meta.appendChild(resSpan);
  }

  const bitrateLabel = formatBitrate(video.bandwidth);
  if (bitrateLabel) {
    const bwSpan = document.createElement('span');
    bwSpan.textContent = bitrateLabel;
    meta.appendChild(bwSpan);
  }

  const sizeLabel = formatBytes(video.sizeBytes);
  if (sizeLabel) {
    const sizeSpan = document.createElement('span');
    sizeSpan.textContent = sizeLabel;
    meta.appendChild(sizeSpan);
  }

  const durationLabel = formatDuration(video.duration);
  if (durationLabel) {
    const durSpan = document.createElement('span');
    durSpan.textContent = durationLabel;
    meta.appendChild(durSpan);
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.className = 'btn btn-download';

  if (video.encrypted) {
    downloadBtn.textContent = 'Protegido';
    downloadBtn.disabled = true;
  } else {
    downloadBtn.textContent = 'Baixar';
    downloadButtonsByUrl.set(video.url, downloadBtn);

    if (video.hlsProgress) {
      applyHlsProgressToButton(
        downloadBtn,
        video.hlsProgress.completed,
        video.hlsProgress.total
      );
    }

    downloadBtn.addEventListener('click', async () => {
      downloadBtn.disabled = true;
      downloadBtn.textContent = video.isHls ? 'Carregando playlist...' : 'Iniciando...';
      showBanner('');
      try {
        const res = await chrome.runtime.sendMessage({
          target: 'background',
          type: 'DOWNLOAD_VIDEO',
          url: video.url,
          filename: video.suggestedFilename,
          isHls: Boolean(video.isHls)
        });

        if (!res || !res.ok) {
          showBanner(res?.error || 'Não foi possível iniciar o download.');
          downloadBtn.disabled = false;
          downloadBtn.textContent = 'Baixar';
          return;
        }

        if (!res.startedHls) {
          downloadBtn.textContent = 'Baixando!';
          setTimeout(() => {
            downloadBtn.disabled = false;
            downloadBtn.textContent = 'Baixar';
          }, 1500);
        }
      } catch (err) {
        showBanner(err?.message || 'Erro ao iniciar download.');
        downloadBtn.disabled = false;
        downloadBtn.textContent = 'Baixar';
      }
    });
  }

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-copy';
  copyBtn.textContent = 'Copiar URL';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(video.url);
      copyBtn.textContent = 'Copiado!';
      setTimeout(() => {
        copyBtn.textContent = 'Copiar URL';
      }, 1500);
    } catch {
      showBanner('Não foi possível copiar a URL.');
    }
  });

  actions.appendChild(downloadBtn);
  actions.appendChild(copyBtn);

  card.appendChild(title);
  if (pathEl.textContent) {
    card.appendChild(pathEl);
  }
  card.appendChild(meta);
  card.appendChild(actions);

  return card;
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== 'popup') {
    return;
  }

  const btn = downloadButtonsByUrl.get(message.url);

  if (message.type === 'HLS_PROGRESS') {
    applyHlsProgressToButton(btn, message.completed, message.total);
  } else if (message.type === 'HLS_COMPLETE') {
    if (btn) {
      btn.textContent = 'Concluído!';
      setTimeout(() => {
        btn.disabled = false;
        btn.textContent = 'Baixar';
      }, 2000);
    }
  } else if (message.type === 'HLS_ERROR') {
    showBanner(message.error || 'Erro ao baixar playlist HLS.');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Baixar';
    }
  }
});

async function loadVideos() {
  showBanner('');
  videoList.innerHTML = '';
  downloadButtonsByUrl.clear();
  emptyState.classList.add('hidden');
  blobNotice.classList.add('hidden');
  refreshBtn.disabled = true;

  try {
    const res = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'GET_VIDEOS'
    });

    if (!res || !res.ok) {
      showBanner(res?.error || 'Erro ao verificar a aba ativa.');
      return;
    }

    if (res.restricted) {
      showBanner(res.reason, true);
      return;
    }

    if (res.hasBlobVideos) {
      blobNotice.classList.remove('hidden');
    }

    if (!res.videos || res.videos.length === 0) {
      emptyState.classList.remove('hidden');
      return;
    }

    for (const video of res.videos) {
      videoList.appendChild(createVideoCard(video));
    }
  } catch (err) {
    showBanner(err?.message || 'Erro ao buscar vídeos.');
  } finally {
    refreshBtn.disabled = false;
  }
}

refreshBtn.addEventListener('click', loadVideos);
document.addEventListener('DOMContentLoaded', loadVideos);
