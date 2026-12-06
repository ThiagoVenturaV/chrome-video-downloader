# Baixador de Vídeos HTML5 e HLS (Chrome Extension - Manifest V3)

Extensão para detectar e baixar arquivos de vídeo HTML5 diretos (`.mp4`, `.webm`, `.ogg`, `.mov`) e playlists HLS / MSE (`.m3u8`) **sem DRM** que estejam rodando na aba ativa, respeitando as políticas dos sites.

## Como instalar no Chrome

1. Abra o Google Chrome e acesse `chrome://extensions/`.
2. Ative o **Modo do desenvolvedor** (*Developer mode*) no canto superior direito.
3. Clique em **Carregar sem compactação** (*Load unpacked*).
4. Selecione a pasta `chrome-video-downloader`.
5. Fixe o ícone da extensão na barra do Chrome.

## Como usar

1. Abra uma página com vídeo e dê play (para o navegador carregar a mídia ou a playlist `.m3u8`).
2. Clique no ícone da extensão **Baixador de Vídeos HTML5** — o badge azul no ícone mostra quantos vídeos foram encontrados na aba.
3. Clique em **Baixar** para salvar o arquivo no seu PC (playlists HLS não criptografadas são montadas localmente em `.ts` ou `.mp4` e salvas via diálogo do Chrome) ou em **Copiar URL**.

## Limitações e respeito às políticas dos sites

- **Sem contorno de DRM ou criptografia**: A extensão não quebra DRM, bloqueia playlists HLS que contenham `#EXT-X-KEY` (diferente de `NONE`) ou `#EXT-X-SESSION-KEY`, e ignora plataformas com restrição explícita de download (como YouTube, Netflix, Disney+, Prime Video, Max, Globoplay, Twitch, etc.).
- **MSE / HLS**: Playlists `.m3u8` master selecionam automaticamente a variante de maior largura de banda (`BANDWIDTH`), baixam os segmentos em paralelo e salvam como `.mp4` (quando fMP4/EXT-X-MAP) ou `.ts`.
