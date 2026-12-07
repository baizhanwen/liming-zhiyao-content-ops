export type VideoPlayerState = "idle" | "resolving" | "ready" | "gesture" | "failed";

type PlaybackOptions = {
  archiveUrl: string | null;
  resolveOrigin?: (signal: AbortSignal) => Promise<string | null>;
  onState: (state: VideoPlayerState) => void;
};

export function createAnalysisVideoPlayback(video: HTMLVideoElement, options: PlaybackOptions) {
  let source: "origin" | "archive" | null = null;
  let lookup: AbortController | null = null;
  let wantsPlay = false;
  let disposed = false;
  let attempt = 0;
  let position = 0;
  let watchedTime = 0;
  let pendingSeek: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clearTimer() { clearTimeout(timer); timer = undefined; }

  function applySeek() {
    if (pendingSeek === null || video.readyState < 1) return;
    const time = Number.isFinite(video.duration) ? Math.min(pendingSeek, video.duration) : pendingSeek;
    try { video.currentTime = time; pendingSeek = null; } catch { /* Retry once metadata is ready. */ }
  }

  function playCurrent() {
    const current = attempt;
    options.onState("ready");
    void video.play().catch((error: unknown) => {
      if (disposed || current !== attempt || !wantsPlay) return;
      const name = error && typeof error === "object" && "name" in error ? error.name : "";
      if (name === "AbortError") return;
      if (name === "NotAllowedError") {
        wantsPlay = false;
        clearTimer();
        options.onState("gesture");
      } else {
        sourceFailed();
      }
    });
  }

  function watchOrigin() {
    if (source !== "origin" || !wantsPlay) return;
    if (timer !== undefined && watchedTime === video.currentTime) return;
    clearTimer();
    watchedTime = video.currentTime;
    timer = setTimeout(() => {
      timer = undefined;
      if (source !== "origin" || !wantsPlay || video.ended) return;
      if (video.currentTime === watchedTime) sourceFailed();
      else watchOrigin();
    }, 5_000);
  }

  function setSource(kind: "origin" | "archive", url: string) {
    clearTimer();
    attempt++;
    source = kind;
    // Source replacement resets the native playhead; keep the requested seek for loadedmetadata.
    pendingSeek = pendingSeek ?? (position > 0 ? position : null);
    video.src = url;
    options.onState("ready");
    if (wantsPlay) {
      playCurrent();
      watchOrigin();
    }
  }

  function sourceFailed() {
    clearTimer();
    if (source === "origin" && video.readyState >= 1 && video.currentTime > 0) position = video.currentTime;
    if (source !== "archive" && options.archiveUrl) {
      setSource("archive", options.archiveUrl);
    } else {
      attempt++;
      wantsPlay = false;
      options.onState("failed");
    }
  }

  async function resolve() {
    if (!options.resolveOrigin) { sourceFailed(); return; }
    const request = new AbortController();
    lookup = request;
    options.onState("resolving");
    timer = setTimeout(() => {
      request.abort();
      lookup = null;
      sourceFailed();
    }, 2_500);
    let url: string | null = null;
    try { url = await options.resolveOrigin(request.signal); } catch { /* Use the authorized archived copy. */ }
    if (disposed || lookup !== request || request.signal.aborted) return;
    lookup = null;
    clearTimer();
    if (url) setSource("origin", url);
    else sourceFailed();
  }

  function start(seconds?: number) {
    wantsPlay = true;
    if (seconds !== undefined) { pendingSeek = Math.max(0, seconds); position = pendingSeek; }
    if (lookup) return;
    if (source) {
      applySeek();
      if (video.error) {
        if (source === "archive" && options.archiveUrl) setSource("archive", options.archiveUrl);
        else { source = null; void resolve(); }
      } else { playCurrent(); watchOrigin(); }
    } else { void resolve(); }
  }

  function pause() {
    wantsPlay = false;
    clearTimer();
    if (lookup) {
      lookup.abort();
      lookup = null;
      options.onState("idle");
    }
    video.pause();
  }
  function nativePause() {
    if (video.paused && !video.error && !video.ended) { wantsPlay = false; clearTimer(); }
  }
  function nativePlay() {
    wantsPlay = true;
    options.onState("ready");
    watchOrigin();
  }
  function timeUpdate() {
    if (video.readyState >= 1 && pendingSeek === null) position = video.currentTime;
  }
  function nativeError() { if (video.error) sourceFailed(); }
  function ended() { clearTimer(); wantsPlay = false; }
  const events = { loadedmetadata: applySeek, canplay: applySeek, timeupdate: timeUpdate, play: nativePlay,
    pause: nativePause, waiting: watchOrigin, stalled: watchOrigin, playing: watchOrigin, ended,
    error: nativeError };
  for (const [name, listener] of Object.entries(events)) video.addEventListener(name, listener);

  return { start, pause, dispose() {
    disposed = true;
    clearTimer();
    lookup?.abort();
    for (const [name, listener] of Object.entries(events)) video.removeEventListener(name, listener);
  } };
}

export type AnalysisVideoPlayback = ReturnType<typeof createAnalysisVideoPlayback>;
