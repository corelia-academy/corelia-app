import { useEffect, useRef, useState } from "react";
import { loadYoutubePlayerApi, type YoutubePlayer } from "@/lib/youtubePlayerApi";
import { cn } from "@/lib/utils";
import { useLearningTranslation } from "./useLearningTranslation";
import { LESSON_MEDIA_MAX_HEIGHT } from "./lessonLayout";

type Props = { url: string; title: string; flush?: boolean };
export function YoutubeLessonVideo(props: Props) {
  const { i18n } = useLearningTranslation();
  const language = i18n.language;
  return <Player key={`${props.url}:${language}`} {...props} language={language} />;
}
function Player({ url, title, flush = false, language }: Props & { language: string }) {
  const { t } = useLearningTranslation();
  const container = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const host = container.current!;
    const frame = document.createElement("iframe");
    const src = new URL(url);
    src.searchParams.set("enablejsapi", "1");
    src.searchParams.set("origin", window.location.origin);
    src.searchParams.set("autoplay", "1");
    src.searchParams.set("playsinline", "1");
    src.searchParams.set("cc_load_policy", "1");
    src.searchParams.set("cc_lang_pref", language);
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    frame.src = src.toString();
    frame.title = title;
    frame.className = "mx-auto block aspect-video h-full max-w-full";
    frame.allow = "autoplay; encrypted-media; picture-in-picture";
    frame.allowFullscreen = true;
    host.append(frame);
    let cancelled = false;
    let player: YoutubePlayer | undefined;
    const fail = () => { if (!cancelled) setFailed(true); };
    const timer = setTimeout(fail, 25_000);
    frame.onerror = fail;
    void loadYoutubePlayerApi().then(api => {
      if (cancelled) return;
      player = new api.Player(frame, { events: {
        onReady: () => { clearTimeout(timer); },
        onError: () => { clearTimeout(timer); fail(); },
      } });
    }).catch(fail);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      frame.onerror = null;
      player?.destroy();
      host.replaceChildren();
    };
  }, [url, title, language]);
  return <div className={flush ? "border-b border-border" : "space-y-3"}>
    <div ref={container} className={cn("aspect-video w-full overflow-hidden bg-background", !flush && "rounded-xl")} style={flush ? { maxHeight: LESSON_MEDIA_MAX_HEIGHT } : undefined} />
    {failed && <p role="alert" className={flush ? "px-4 py-3 sm:px-6 md:px-8xl" : undefined}>{t("learning.videoError")}</p>}
  </div>;
}
