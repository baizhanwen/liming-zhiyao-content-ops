"use client";

import { useContext, useEffect, useState } from "react";
import { Activity, Cpu, Database, HardDrive, MemoryStick, RefreshCw, Server, Video } from "lucide-react";
import { AppShell, NavigationScope, PlatformOperationsAccess } from "./AppShell";
import { ModuleHeader } from "./ModuleHeader";
import "./platform-operations.css";

const capacityReasons = {
  warming: "正在采样", cooldown: "等待负载稳定", ready: "按需扩容", memory: "内存余量不足",
  cpu: "CPU 繁忙", ceiling: "已达到当前资源上限", unknown: "采样异常，按单任务运行",
};
const stateLabels = { ok: "正常", offline: "未连接", warning: "需关注", unknown: "未知", error: "异常" };
const services = [
  ["web", "工作台", Server], ["database", "业务数据库", Database],
  ["media", "媒体存储", HardDrive], ["analyzer", "视频分析服务", Video],
] as const;
type Overview = {
  sampleAt: number | null;
  heartbeat: number | null;
  cores: number | null;
  cpu: number | null;
  uptime: number | null;
  memory: { total: number; free: number; used: number } | null;
  disk: { total: number; free: number; used: number } | null;
  queue: {
    waiting: number; running: number; stopping: number; recovering: number; unclassified: number;
    total: number; limit: number; failed: number; stale: number; maxWaitSeconds?: number | null;
  } | null;
  capacity: { limit: number; max: number; reason: keyof typeof capacityReasons } | null;
  states: Record<typeof services[number][0] | "memory" | "disk" | "cpu" | "queue", keyof typeof stateLabels>;
  history: { cpu: number | null; memory: number | null }[];
};

const clock = (value: number) => new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
const size = (bytes: number) => (bytes / 1024 ** 3).toFixed(1) + " GiB";
function duration(seconds?: number | null) {
  if (seconds == null) return "—";
  if (seconds < 60) return seconds + "秒";
  if (seconds < 3600) return Math.floor(seconds / 60) + "分" + seconds % 60 + "秒";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "小时" + Math.floor(seconds % 3600 / 60) + "分";
  return Math.floor(seconds / 86400) + "天" + Math.floor(seconds % 86400 / 3600) + "小时";
}

function Queue({ queue }: { queue: Overview["queue"] }) {
  const full = queue && queue.total >= queue.limit;
  return (
    <section className="po-card po-queue" aria-labelledby="po-queue-title">
      <div className="po-heading">
        <h2 id="po-queue-title">视频分析队列</h2>
        <span>{queue ? "全平台" : "未取得队列数据"}</span>
      </div>
      <dl>
        <div><dt>排队中</dt><dd>{queue?.waiting ?? "—"}</dd></div>
        <div><dt>处理中</dt><dd>{queue?.running ?? "—"}</dd></div>
        <div><dt>停止中</dt><dd>{queue?.stopping ?? "—"}</dd></div>
        <div><dt>最长等待</dt><dd>{duration(queue?.maxWaitSeconds)}</dd></div>
        <div className="po-total" data-alert={!!full}>
          <dt>未结束任务{full && <span role="status">队列已满</span>}</dt>
          <dd>{queue ? <>{queue.total}<small> / {queue.limit}</small></> : "—"}</dd>
          {queue && <progress aria-label="队列占用" max={queue.limit} value={queue.total} />}
        </div>
      </dl>
    </section>
  );
}

function Resources({ data }: { data: Overview }) {
  const { memory, cpu, disk, history, states } = data;
  const metrics = [
    ["cpu", "CPU 使用率", Cpu, cpu, data.cores != null && data.uptime != null ? data.cores + " 核 · 已运行 " + Math.floor(data.uptime / 3600) + " 小时" : "仅服务器运行环境采集"],
    ["memory", "内存使用率", MemoryStick, memory?.used ?? null, memory ? "已用 " + size(memory.total - memory.free) + " / " + size(memory.total) : "仅服务器运行环境采集"],
    ["disk", "媒体盘使用率", HardDrive, disk?.used ?? null, disk ? "可用 " + size(disk.free) + " / " + size(disk.total) : "仅服务器运行环境采集"],
  ] as const;
  return (
    <div className="po-resources">
      {metrics.map(([key, label, Icon, value, hint]) => {
        const points = key === "disk" ? [] : history.flatMap((row, i) => {
          const usage = row[key];
          const x = 300 - (history.length - 1 - i) * 300 / Math.max(9, history.length - 1);
          return usage == null ? [] : [x + "," + (41 - usage * 0.38)];
        });
        return (
          <section className="po-card po-resource" key={key} data-alert={states[key] === "warning"}>
            <h2><Icon size={17} aria-hidden="true" />{label}</h2>
            <strong>{value == null ? "—" : value + "%"}</strong>
            <p>{hint}</p>
            {points.length > 1
              ? <svg viewBox="0 0 300 44" preserveAspectRatio="none" role="img" aria-label={label + "趋势"}>
                  <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" points={points.join(" ")} />
                </svg>
              : value != null && <progress max={100} value={value} aria-label={label} />}
          </section>
        );
      })}
    </div>
  );
}

function Services({ data }: { data: Overview }) {
  const { capacity, queue, states } = data;
  return (
    <div className="po-services">
      <section className="po-card">
        <div className="po-heading"><h2>服务状态</h2>{data.heartbeat && <span>分析心跳 {clock(data.heartbeat)}</span>}</div>
        {services.map(([key, name, Icon]) => (
          <div className="po-service" key={key}>
            <Icon size={16} aria-hidden="true" />{name}
            <span data-state={states[key]}>{stateLabels[states[key]]}</span>
          </div>
        ))}
      </section>
      <section className="po-card po-capacity">
        <div className="po-heading"><h2>并发与提醒</h2>
          <span>{capacity ? capacityReasons[capacity.reason] : "暂无并发数据"}</span>
        </div>
        <dl>
          <div><dt>当前并发上限</dt><dd>{capacity?.limit ?? "—"}</dd></div>
          <div><dt>配置上限</dt><dd>{capacity?.max ?? "—"}</dd></div>
        </dl>
        <div className="po-notes" aria-live="polite">
          {queue && <p>近 24 小时失败 {queue.failed} 项 · 长时间无进度 {queue.stale} 项</p>}
          {!!queue?.recovering && <p>排队任务中有 {queue.recovering} 项等待恢复。</p>}
          {!!queue?.unclassified && <p>另有 {queue.unclassified} 项占用队列名额，状态待核查。</p>}
          {queue && capacity && queue.running + queue.stopping > capacity.limit && <p>等待已有任务结束，暂不领取新任务。</p>}
          {states.analyzer === "offline" && <p>分析服务心跳中断，任务可能暂时无法处理。</p>}
          {states.memory === "warning" && <p>内存使用率偏高</p>}
          {states.cpu === "warning" && <p>CPU 使用率偏高</p>}
          {states.disk === "warning" && <p>媒体盘剩余空间不足</p>}
        </div>
      </section>
    </div>
  );
}

function Dashboard({ organizationId }: { organizationId: string }) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let active = true;
    let request: AbortController | null = null;
    async function refresh() {
      if (!active || document.hidden || request) return;
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 12000);
      setPending(true);
      try {
        const res = await fetch("/api/platform-ops?" + new URLSearchParams({ organizationId }), {
          cache: "no-store", signal: controller.signal, redirect: "error",
        });
        if (!active || request !== controller) return;
        if (res.status === 401 || res.status === 403) {
          setData(null);
          setError(res.status === 401 ? "登录已过期，请重新登录。" : "仅技术人员可查看平台运维。");
          if (res.status === 401) window.location.replace("/login?returnTo=" + encodeURIComponent(location.pathname + location.search));
          return;
        }
        if (!res.ok) throw new Error();
        const snapshot: Overview = await res.json();
        if (active && request === controller) { setData(snapshot); setError(""); }
      } catch {
        if (active && request === controller) { setData(null); setError("暂时无法读取运维数据，请稍后刷新。"); }
      } finally {
        clearTimeout(timeout);
        if (active && request === controller) { request = null; setPending(false); }
      }
    }
    function visibility() {
      if (!document.hidden) { void refresh(); return; }
      request?.abort();
      request = null;
      setData(null);
    }
    void refresh();
    const timer = setInterval(refresh, 10000);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active = false;
      request?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [organizationId, revision]);

  return (
    <div className="po-dashboard">
      <div className="po-toolbar">
        <h2><Activity size={18} aria-hidden="true" />运行概览</h2>
        <span>{data?.sampleAt ? clock(data.sampleAt) + " 采样 · 每 10 秒刷新" : "只读"}</span>
        <button type="button" disabled={pending} onClick={() => setRevision(value => value + 1)}>
          <RefreshCw size={15} aria-hidden="true" />刷新
        </button>
      </div>
      {error ? <div role="alert" className="management-state">{error}</div> : data
        ? <><Queue queue={data.queue} /><Resources data={data} /><Services data={data} /></>
        : <div role="status" className="management-state">正在读取运维数据…</div>}
    </div>
  );
}

function OperationsPanel() {
  const access = useContext(PlatformOperationsAccess);
  const { organizationId } = useContext(NavigationScope);
  if (access === "checking") return <div className="management-state" role="status">正在确认权限…</div>;
  if (access === "denied") return <div role="alert" className="management-state">仅技术人员可查看平台运维。</div>;
  return <Dashboard key={organizationId} organizationId={organizationId} />;
}

export function PlatformOperations() {
  return (
    <AppShell activePath="/platform-ops">
      <ModuleHeader title="平台运维" />
      <OperationsPanel />
    </AppShell>
  );
}
