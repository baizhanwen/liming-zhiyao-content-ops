"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Play } from "lucide-react";
import { createAnalysisVideoPlayback, type AnalysisVideoPlayback, type VideoPlayerState } from "../lib/analysis-video-playback";
import { scopedFetch } from "../lib/client-scope";
import "./analysis-video-player.css";

type Props = {
  archiveUrl: string | null;
  resolverUrl: string | null;
  poster?: string;
  captions: string | undefined;
  playbackRef: RefObject<AnalysisVideoPlayback | null>;
  mediaRef: RefObject<HTMLVideoElement | HTMLAudioElement | null>;
};

export function AnalysisVideoPlayer({ archiveUrl, resolverUrl, poster, captions, playbackRef, mediaRef }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<VideoPlayerState>("idle");
  useLayoutEffect(() => {
    if (!video.current) return;
    const element = video.current;
    mediaRef.current = element;
    const control = createAnalysisVideoPlayback(element, { archiveUrl, onState: setState,
      resolveOrigin: resolverUrl ? async signal => {
        const response = await scopedFetch(resolverUrl, { signal, cache: "no-store" });
        if (!response.ok) return null;
        const data: { url?: string | null } = await response.json();
        return typeof data.url === "string" && data.url.startsWith("https://") ? data.url : null;
      } : undefined,
    });
    playbackRef.current = control;
    return () => {
      control.dispose();
      if (element.hasAttribute("src")) {
        element.pause();
        element.removeAttribute("src");
        element.load();
      }
      mediaRef.current = null;
      playbackRef.current = null;
    };
  }, [archiveUrl, resolverUrl, mediaRef, playbackRef]);

  return <div className="analysis-video-player">
    <video ref={video} playsInline controls={state === "ready" || state === "gesture"} preload="none" poster={poster}>
      <track kind="captions" srcLang="zh" label="中文" src={captions} />
    </video>
    {state !== "ready" && <div className="analysis-video-actions">
      {state === "resolving" ? <><span role="status">正在连接播放源…</span><button type="button" onClick={() => playbackRef.current?.pause()}>取消</button></> :
        <>{state === "failed" && <span role="alert">暂时无法播放</span>}
          <button type="button" onClick={() => playbackRef.current?.start()}><Play size={18} aria-hidden="true" />
            {state === "gesture" ? "继续播放" : state === "failed" ? "重试播放" : "播放视频"}
          </button></>}
    </div>}
  </div>;
}
