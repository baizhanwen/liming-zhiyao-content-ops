"use client";

import { useEffect, useRef, useState } from "react";
import { scopedFetch } from "../lib/client-scope";
import { readApiError } from "../lib/client-format";
import { contentTimeLabel } from "../lib/content-analysis-presentation";
import { maxSubtitleTimeMs, subtitleInspectionWindowMs } from "../lib/subtitle-inspection";
import "./subtitle-inspection.css";

type Segment = { startMs: number; endMs: number; text: string };
type Source = { organizationId: string; projectId: string; videoId: string; mediaAssetId: string };
type Frame = { timestampMs: number; lines: string[]; imageBase64: string };
type Result = { id: string; status: "queued" | "running" | "completed" | "failed"; startMs: number; endMs: number; frames?: Frame[]; error?: string };
type SaveSentence = (index: number, text: string, reanalyze: boolean) => Promise<string | null>;
type Props = Source & { segments: Segment[]; originals: Segment[]; busy: boolean; onSave?: SaveSentence; onLocate?: (ms: number) => void };

function timeRange(start: number, end: number) {
  return `${contentTimeLabel(start)} – ${contentTimeLabel(end)}`;
}

function FrameEvidence({ organizationId, projectId, videoId, mediaAssetId, startMs, endMs, onUse, busy }: Source & {
  startMs: number; endMs: number; onUse?: (text: string) => void; busy: boolean;
}) {
  const [request, setRequest] = useState<{ resumeId?: string } | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [failure, setFailure] = useState<{ message: string; resumeId?: string } | null>(null);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    let timer: number | undefined, inspectionId = request.resumeId;
    const deadline = window.setTimeout(() => {
      controller.abort(); window.clearTimeout(timer);
      setFailure({ message: "等待超时，可稍后再次读取核对结果。", resumeId: inspectionId });
    }, 90_000);
    const path = `/api/videos/${encodeURIComponent(videoId)}/subtitle-inspection`;
    async function load() {
      try {
        const response = inspectionId
          ? await scopedFetch(`${path}?${new URLSearchParams({ organizationId, projectId, inspectionId })}`, { signal: controller.signal })
          : await scopedFetch(path, {
            signal: controller.signal, method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ organizationId, projectId, mediaAssetId, startMs, endMs }),
          });
        if (!response.ok) {
          if (response.status === 404) inspectionId = undefined;
          throw new Error(await readApiError(response));
        }
        const body = await response.json() as Result;
        if (controller.signal.aborted) return;
        if (!body.id || (inspectionId && inspectionId !== body.id) || body.startMs !== startMs || body.endMs !== endMs) {
          throw new Error("返回的画面与所选时段不符，请重新核对。");
        }
        inspectionId = body.id;
        setResult(body);
        if (body.status === "queued" || body.status === "running") timer = window.setTimeout(load, 2000);
        else window.clearTimeout(deadline);
      } catch (reason) {
        window.clearTimeout(deadline);
        if (!controller.signal.aborted) setFailure({ message: reason instanceof Error ? reason.message : "暂时无法读取画面。", resumeId: inspectionId });
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); window.clearTimeout(deadline); };
  }, [organizationId, projectId, videoId, mediaAssetId, startMs, endMs, request]);

  function begin(resumeId?: string) {
    setFailure(null); setResult(null); setRequest({ resumeId });
  }

  if (!request) return <button type="button" className="secondary-button" disabled={busy} onClick={() => begin()}>提取这段画面字幕</button>;
  if (failure || result?.status === "failed") return <div className="subtitle-inspection-feedback">
    <span role="alert">{failure?.message || result?.error || "字幕识别失败。"}</span>
    <button type="button" disabled={busy} onClick={() => begin(failure?.resumeId)}>{failure?.resumeId ? "重新读取" : "重试"}</button>
  </div>;
  if (result?.status !== "completed") return <p role="status">{result?.status === "queued" ? "已排队，等候提取原片画面…" : "正在提取画面并识别字幕…"}</p>;
  return <div className="subtitle-inspection-frames" aria-label="原片画面与识别文字">
    {!result.frames?.length && <p role="status">这个时段没有可用的画面。</p>}
    {result.frames?.map(frame => <figure key={frame.timestampMs}>
      {/* eslint-disable-next-line @next/next/no-img-element -- The private JPEG preview is already bounded and included in the OCR response. */}
      <img src={`data:image/jpeg;base64,${frame.imageBase64}`} alt={`${contentTimeLabel(frame.timestampMs)} 的原片画面`} />
      <figcaption><div><time>{contentTimeLabel(frame.timestampMs)}</time><small> · 画面识别文字</small></div>
        {frame.lines.length ? <><p>{frame.lines.join("\n")}</p>{onUse && <button type="button" disabled={busy} onClick={() => onUse(frame.lines.join("\n"))}>插入到校正稿</button>}</>
          : <p>未识别到文字</p>}
      </figcaption>
    </figure>)}
  </div>;
}

function SentenceComparison({ row, index, original, onSave, onLocate, busy, ...source }: Source & {
  row: Segment; index: number; original?: string; onSave?: SaveSentence; onLocate?: (ms: number) => void; busy: boolean;
}) {
  const [offset, setOffset] = useState(0);
  const [text, setText] = useState(row.text);
  const [saveError, setSaveError] = useState("");
  const editor = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<{ start: number; end: number } | null>(null);
  const start = row.startMs + offset * subtitleInspectionWindowMs;
  const end = Math.min(start + subtitleInspectionWindowMs, row.endMs);
  const windows = Math.ceil((row.endMs - row.startMs) / subtitleInspectionWindowMs);
  const changed = Boolean(text.trim() && text.trim() !== row.text.trim());
  function insertSubtitle(subtitle: string) {
    const { start, end } = selection.current ?? { start: text.length, end: text.length };
    const updated = text.slice(0, start) + subtitle + text.slice(end);
    if (updated.length > 2000) { setSaveError("单句最多 2000 字，请先选中要替换的文字。"); return; }
    const next = start + subtitle.length;
    setSaveError(""); setText(updated); selection.current = { start: next, end: next };
    window.requestAnimationFrame(() => { editor.current?.focus(); editor.current?.setSelectionRange(next, next); });
  }
  async function save(reanalyze: boolean) {
    if (!onSave || !changed || busy) return;
    setSaveError(await onSave(index, text.trim(), reanalyze) || "");
  }
  return <div className="subtitle-inspection-comparison">
    <div className="subtitle-inspection-original"><strong>原稿句子</strong><p>{row.text}</p>
      {original && original !== row.text && <><strong>原始转写</strong><p>{original}</p></>}
      {onLocate && <button type="button" onClick={() => onLocate(start)}>播放原声 · {contentTimeLabel(start)}</button>}
    </div>
    {windows > 1 && <label>核对时段<select value={offset} disabled={busy} onChange={e => setOffset(Number(e.target.value))}>
      {Array.from({ length: windows }, (_, slot) => {
        const rangeStart = row.startMs + slot * subtitleInspectionWindowMs;
        return <option key={slot} value={slot}>{timeRange(rangeStart, Math.min(row.endMs, rangeStart + subtitleInspectionWindowMs))}</option>;
      })}
    </select></label>}
    <FrameEvidence key={offset} {...source} startMs={start} endMs={end} busy={busy} onUse={onSave ? insertSubtitle : undefined} />
    {onSave ? <><label>校正后的句子<textarea ref={editor} value={text} maxLength={2000} disabled={busy}
      onBlur={e => { selection.current = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd }; }}
      onChange={e => setText(e.target.value)} /></label><small>选中要替换的文字，或将光标放在要插入字幕的位置。</small>
      <div className="subtitle-inspection-actions">
        <button type="button" disabled={busy || text === row.text} onClick={() => { selection.current = null; setText(row.text); setSaveError(""); }}>保留原句</button>
        <button type="button" className="secondary-button" disabled={busy || !changed} onClick={() => void save(false)}>保存校正版</button>
        <button type="button" className="secondary-button" disabled={busy || !changed} onClick={() => void save(true)}>保存并重新分析</button>
      </div>{saveError && <p role="alert">{saveError}</p>}</> : <p>历史版本可查看画面。要保存校正，请切换到最新版本。</p>}
  </div>;
}

export function SubtitleInspection({ segments, originals, busy, onSave, onLocate, ...source }: Props) {
  const [open, setOpen] = useState(false), [index, setIndex] = useState(-1);
  const timed = segments.map((row, index) => ({ row, index })).filter(({ row }) =>
    row.text.trim() && Number.isInteger(row.startMs) && Number.isInteger(row.endMs)
    && row.startMs >= 0 && row.endMs > row.startMs && row.endMs <= maxSubtitleTimeMs);
  if (!timed.length) return null;
  const selected = timed.find(item => item.index === index);
  const matching = selected && originals.filter(row => row.startMs === selected.row.startMs && row.endMs === selected.row.endMs);
  return <details className="subtitle-inspection" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>按句核对画面字幕</summary>
    {open && <div className="subtitle-inspection-body">
      <label>选择要核对的句子<select value={index} disabled={busy} onChange={e => setIndex(Number(e.target.value))}>
        <option value={-1}>选择一句口播稿</option>
        {timed.map(({ row, index }) => <option key={index} value={index}>{contentTimeLabel(row.startMs)} · {row.text}</option>)}
      </select></label>
      {selected && <SentenceComparison key={JSON.stringify([index, selected.row])} {...source} {...selected}
        original={matching?.length === 1 ? matching[0].text : undefined} onSave={onSave} onLocate={onLocate} busy={busy} />}
    </div>}
  </details>;
}
