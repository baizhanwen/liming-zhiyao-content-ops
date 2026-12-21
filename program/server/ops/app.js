"use strict";
const workbench = document.documentElement.dataset.workbench;
if (workbench && window.parent !== window) {
  const reportHeight = () => window.parent.postMessage({
    type: "liming:operations-layout", height: Math.ceil(document.body.getBoundingClientRect().height),
  }, workbench);
  new ResizeObserver(reportHeight).observe(document.body);
  window.addEventListener("load", reportHeight);
}
const select = selector => document.querySelector(selector);
const text = (id, value) => { select("#" + id).textContent = value; };
const element = (name, label, css = "") => {
  const node = document.createElement(name);
  if (label != null) node.textContent = label;
  node.className = css;
  return node;
};
const clock = value => new Date(value).toLocaleString("zh-CN", { hour12: false });
const size = value => (value / (1024 ** 3)).toFixed(1) + " GiB";
const percent = value => value == null ? "—" : value + "%";
const tabs = { overview: "运行概览", events: "服务事件", audit: "操作审计" };
const services = { web: "客户工作台", database: "业务数据库", media: "媒体存储", analyzer: "视频分析服务",
  cpu: "CPU 使用率", disk: "媒体盘空间", memory: "内存使用率", queue: "分析队列" };
const actions = { web: "重启工作台", analyzer: "重启分析服务", setup: "一键配置环境并启动", check: "重新检测",
  start: "启动分析服务", stop: "停止分析服务", environment: "查看本机环境", login: "登录后台", logout: "退出登录",
  grant: "授予控制权限", revoke: "撤销控制权限", disable: "停用账号", reset: "重置账号", activate: "激活账号",
  invite: "签发开通凭证", pair: "领取绑定信息", verify: "动态码校验", events: "查看事件", audit: "查看审计", view: "查看概览" };
const labels = { ok: "正常", unknown: "未知", warning: "需关注", offline: "未连接", error: "异常", accepted: "已受理",
  denied: "已拒绝", requested: "已请求", failed: "失败", ready: "已就绪", missing: "待安装", checking: "检测中" };
function badge(state, log = false) {
  return element("span", log && state === "ok" ? "成功" : labels[state] ?? "未知",
    "badge " + (state === "error" ? "error-state" : state));
}
let token = "", ticket = "", tab = "overview", command = "", expiry, pending = false;
async function api(route, payload = {}) {
  const session = token;
  const res = await fetch("/ops/" + route, {
    method: "POST", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { "content-type": "application/json", ...(session && { authorization: "Bearer " + session }) },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (session && token !== session) throw new Error("登录状态已更新。");
  if (res.status === 401 && session && route !== "control") exit("登录已过期，请重新登录。");
  if (!res.ok) throw new Error(data.error || "请求未完成。");
  return data;
}
const reason = error => error instanceof TypeError || error.name === "TimeoutError" ? "未能连接运维服务，请稍后重试。" : error.message;
function showForm(mode) {
  const login = mode === "login";
  for (const form of document.querySelectorAll("#gate form")) {
    form.hidden = form.id !== mode;
    form.reset();
  }
  if (mode !== "activate") {
    ticket = "";
    select("#qr").removeAttribute("src");
    text("secret", ""); text("pairName", "");
  }
  select("#manual").open = false;
  showPassword(false);
  text("title", login ? "运维登录" : "开通运维账号");
  text("intro", login ? "首次开通请打开服务器签发的专属链接。" : mode === "pair"
    ? "激活码在签发后 30 分钟内有效，仅可使用一次。" : "开通后默认只读。请在当前页面完成操作。");
  text("switch", login ? "已有激活码，手动输入" : "返回运维登录");
  text("gateError", "");
}
function showPassword(visible) {
  select("#newPassword").type = visible ? "text" : "password";
  const title = visible ? "隐藏" : "显示";
  text("reveal", title);
  select("#reveal").setAttribute("aria-label", title + "密码");
}
select("#reveal").onclick = () => showPassword(select("#newPassword").type === "password");
async function pair(code) {
  const data = await api("pair", { ticket: code });
  // An older development listener may still expect its original manual code.
  ticket = data.proof || code;
  showForm("activate");
  select("#setupName").value = data.name;
  select("#qr").src = data.qr;
  text("secret", data.secret);
  text("pairName", data.name);
  if (data.expires) {
    const end = new Date(data.expires).toLocaleTimeString("zh-CN", { hour12: false });
    text("intro", (data.local ? "开发机" : "服务器") + " · 默认只读。请在 " + end + " 前完成，勿刷新页面。");
  }
  select("#newPassword").focus();
}
async function fromLink() {
  if (!location.hash) return;
  const code = /^#activate=([\w-]{43})$/.exec(location.hash)?.[1];
  history.replaceState(null, "", "/");
  if (token || select("#switch").disabled) return;
  if (!code) { text("gateError", "开通链接不完整，请重新打开。"); return; }
  showForm("login");
  select("#login").hidden = select("#switch").hidden = select("#switch").disabled = true;
  text("title", "正在检查开通链接");
  text("intro", "正在连接运维服务，请稍候。");
  try { await pair(code); }
  catch (error) { showForm("login"); text("gateError", reason(error)); }
  finally { select("#switch").hidden = select("#switch").disabled = false; }
}
if (workbench) {
  select("#switch").hidden = true;
} else {
  window.addEventListener("hashchange", fromLink);
  void fromLink();
}
function exit(message = "") {
  clearTimeout(expiry);
  token = ""; tab = "overview"; command = "";
  select("#confirm").close();
  select("#console").hidden = true;
  select("#gate").hidden = false;
  select("nav").hidden = select("#logout").hidden = true;
  text("identity", "内部工作区");
  for (const id of ["message", "checks", "rows", "result", "services", "queue", "queueStamp",
    "capacity", "capacityReason", "alerts"]) text(id, "");
  showForm("login");
  text("gateError", message);
}
select("#switch").onclick = () => showForm(select("#login").hidden ? "login" : "pair");
select("#logout").onclick = async () => {
  const request = api("logout");
  exit();
  await request.catch(() => {});
};
for (const form of document.querySelectorAll("#gate form")) form.onsubmit = async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(form));
  const button = form.querySelector(".primary");
  button.disabled = select("#switch").disabled = true;
  text("gateError", "");
  try {
    if (form.id === "pair") {
      await pair(values.ticket.trim());
      return;
    }
    showPassword(false);
    const result = await api(form.id, { name: values.name, password: values.password, ticket, otp: values.otp });
    token = result.token;
    expiry = setTimeout(() => exit("会话已到期，请重新登录。"), Math.max(0, result.expires - Date.now()));
    showForm("login");
    select("#gate").hidden = true;
    select("#console").hidden = select("nav").hidden = select("#logout").hidden = false;
    await openTab("overview", true);
  } catch (error) {
    text("gateError", reason(error));
    if (form.elements.otp) form.elements.otp.value = "";
  } finally { button.disabled = select("#switch").disabled = false; }
};

function plot(id, data, key) {
  const canvas = select(id);
  const ctx = canvas.getContext("2d");
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#dce7e1";
  for (const y of [2, height / 2, height - 2]) ctx.fillRect(0, y, width, 1);
  const valid = data.filter(item => item[key] != null);
  if (!valid.length) return;
  ctx.strokeStyle = "#10766f"; ctx.lineWidth = 3; ctx.lineJoin = "round";
  ctx.beginPath();
  const span = Math.max(valid.length - 1, 9);
  let x, y;
  valid.forEach((item, i) => {
    x = width - 6 - (valid.length - 1 - i) * (width - 12) / span;
    y = 6 + (100 - item[key]) * (height - 12) / 100;
    ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = "#10766f";
  ctx.beginPath(); ctx.arc(x, y, 5, 0, 2 * Math.PI); ctx.fill();
}
function line(name, state, note) {
  const row = element("div", null, "line");
  const label = element("div", name);
  if (note) label.append(element("small", note));
  row.append(label, badge(state));
  return row;
}
function stat(label, value, css = "") {
  const box = element("div", null, "stat " + css);
  box.append(element("small", label), element("strong", value ?? "—"));
  return box;
}
function waitTime(seconds) {
  if (seconds == null) return "—";
  if (seconds < 60) return seconds + "秒";
  if (seconds < 3600) return Math.floor(seconds / 60) + "分" + seconds % 60 + "秒";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "小时" + Math.floor(seconds % 3600 / 60) + "分";
  return Math.floor(seconds / 86400) + "天" + Math.floor(seconds % 86400 / 3600) + "小时";
}
function displayQueue({ queue, sampleAt }) {
  text("queueStamp", "全平台 · " + (queue ? new Date(sampleAt).toLocaleTimeString("zh-CN", { hour12: false }) + " 采样" : "数据暂不可用"));
  const total = stat("未结束任务", queue?.total, "queue-total");
  if (queue?.limit) {
    const bar = element("progress");
    bar.setAttribute("aria-label", "视频分析队列占用");
    bar.max = queue.limit;
    bar.value = queue.total;
    total.querySelector("strong").append(element("small", " / " + queue.limit));
    if (queue.total >= queue.limit) total.append(element("span", "队列已满", "badge warning"));
    total.append(bar);
  }
  select("#queue").replaceChildren(
    stat("排队中", queue?.waiting, "queue-waiting"), stat("处理中", queue?.running),
    stat("停止中", queue?.stopping), stat("最长等待", waitTime(queue?.maxWaitSeconds), "queue-duration"), total);
}
function display({ status: s, user, allowRestart }) {
  const controls = user.control && (s.local || allowRestart);
  text("identity", user.name + (controls ? " · 已授权" : " · 只读"));
  text("stamp", "采样于 " + clock(s.at) + " · 每 10 秒更新");
  text("mode", s.local ? "本地开发" : "服务器");
  text("cpu", percent(s.cpu));
  text("cpuHint", s.cores + " 个逻辑核心 · 主机运行 " + Math.floor(s.uptime / 3600) + " 小时");
  text("memory", percent(s.memory.used));
  text("memHint", "已用 " + size(s.memory.total - s.memory.free) + " / " + size(s.memory.total));
  text("disk", percent(s.disk?.used));
  text("diskHint", s.disk ? "可用 " + size(s.disk.free) + " / " + size(s.disk.total) : "暂未取得磁盘数据");
  select("#diskBar").hidden = !s.disk;
  select("#diskBar").value = s.disk?.used ?? 0;
  plot("#cpuPlot", s.history, "cpu"); plot("#memPlot", s.history, "memory");
  const notes = { web: "检查本机工作台响应", database: s.local ? "本地开发库" : "SQLite · 结构与迁移校验",
    media: s.local ? "本机开发目录" : "私有文件目录 · 读写与空间检查",
    analyzer: s.heartbeat ? "最近心跳 " + clock(s.heartbeat) : "暂无有效心跳" };
  select("#services").replaceChildren(...Object.keys(notes).map(k => line(services[k], s.states[k], notes[k])));
  displayQueue(s);
  select("#capacity").replaceChildren(stat("当前并发上限", s.capacity?.limit), stat("配置上限", s.capacity?.max));
  const alerts = [];
  text("capacityReason", "暂无并发数据");
  if (s.capacity) {
    const { limit, reason } = s.capacity;
    const why = { warming: "正在采样", cooldown: "等待负载稳定", ready: "按需扩容", memory: "内存余量不足",
      cpu: "CPU 繁忙", ceiling: "已达到当前资源上限", unknown: "采样异常，按单任务运行" };
    text("capacityReason", why[reason]);
    if (s.queue && s.queue.running + s.queue.stopping > limit) alerts.push(element("p", "正在等待已有任务结束，暂不领取新任务。"));
  }
  if (s.queue?.recovering) alerts.push(element("p", "排队任务中有 " + s.queue.recovering + " 项等待恢复。"));
  if (s.queue?.unclassified) alerts.push(element("p", "另有 " + s.queue.unclassified + " 项占用队列名额，状态待核查。"));
  if (s.queue) alerts.push(element("p", "过去 24 小时失败 " + s.queue.failed + " 项，长时间无进度 " + s.queue.stale + " 项。"));
  else alerts.push(element("p", "暂时无法读取队列，未知项不计作零。"));
  const issues = Object.entries(s.states).filter(([, state]) => !["ok", "unknown"].includes(state));
  for (const [part, state] of issues) {
    const node = element("p", services[part] + " · " + labels[state]);
    node.prepend(element("b", "提醒"));
    alerts.push(node);
  }
  if (!s.sampleAt) alerts.push(element("p", "未收到有效的工作台采样，请检查服务及汇总目录。"));
  select("#alerts").replaceChildren(...alerts);
  select("#environment").hidden = !s.local;
  select("#controls").hidden = !controls;
  if (controls) {
    text("controlHeading", s.local ? "本机分析服务管理" : "服务管理");
    select("#controls .actions").replaceChildren(...(s.local ? ["setup", "check", "start", "stop"] : ["web", "analyzer"]).map(id => {
      const button = element("button", actions[id], "quiet");
      button.onclick = () => confirmAction(id);
      return button;
    }));
  }
}
function showLogs(rows) {
  const audit = tab === "audit";
  select("#records").classList.toggle("audit", audit);
  text("stamp", "更新于 " + clock(Date.now()));
  text("recordsTitle", audit ? "运维操作记录" : "状态变化记录");
  const head = element("tr");
  const headings = audit ? ["时间", "运维账号", "操作", "结果"] : ["时间", "监测项", "状态"];
  head.append(...headings.map(name => element("th", name)));
  select("#labels").replaceChildren(head);
  select("#empty").hidden = !!rows.length;
  select("#rows").replaceChildren(...rows.map(item => {
    const row = element("tr");
    row.append(element("td", clock(item.at)));
    if (audit) row.append(element("td", item.actor), element("td", actions[item.action] || item.action));
    else row.append(element("td", services[item.category] || item.category));
    const cell = element("td");
    cell.append(badge(audit ? item.result : item.state, audit));
    row.append(cell);
    return row;
  }));
}
let request = 0;
async function openTab(next, open = false) {
  if (!token) return;
  const version = ++request;
  const changed = tab !== next;
  tab = next;
  if (changed) { text("labels", ""); text("rows", ""); text("recordsTitle", "正在读取…"); }
  text("screen", tabs[tab]);
  document.querySelectorAll("nav button").forEach(button => {
    if (button.dataset.tab === tab) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  select("#overview").hidden = tab !== "overview" || open;
  select("#records").hidden = tab === "overview";
  select("#refresh").disabled = pending = true;
  try {
    const data = await api(tab === "overview" ? "status" : tab, { open });
    if (version !== request || !token) return;
    text("message", "");
    if (tab === "overview") { display(data); select("#overview").hidden = false; }
    else showLogs(data.rows);
  } catch (error) {
    if (token && version === request) {
      select("#overview").hidden = true;
      text("message", reason(error));
    }
  } finally { if (version === request) select("#refresh").disabled = pending = false; }
}
for (const button of document.querySelectorAll("nav button")) button.onclick = () => openTab(button.dataset.tab, true);
select("#refresh").onclick = () => openTab(tab);
setInterval(() => { if (token && !pending && !document.hidden && tab === "overview") void openTab(tab); }, 10000);
document.addEventListener("visibilitychange", () => {
  if (token && !document.hidden && !pending) void openTab(tab);
});
select("#inspect").onclick = async () => {
  select("#inspect").disabled = true;
  text("checks", "正在读取本机环境…");
  try {
    const data = await api("environment");
    const flags = { running: "正在执行", failed: "上次操作失败", succeeded: "上次操作完成" };
    select("#checks").replaceChildren(line("分析环境", data.ready ? "ready" : "warning", flags[data.job] || ""),
      ...data.checks.map(item => line(item.label, item.status)));
  } catch (error) { text("checks", reason(error)); }
  finally { select("#inspect").disabled = false; }
};
function confirmAction(action) {
  command = action;
  text("opName", actions[action]);
  text("controlError", "");
  text("warning", ({
    web: "工作台会短暂中断，现有客户登录会话将失效，分析服务也会随之重启。",
    analyzer: "分析服务会暂时不可用，请确认当前没有进行中的任务。",
    setup: "将下载并配置本机所需的依赖、浏览器与模型，可能占用较多磁盘空间。",
    stop: "停止后客户将无法提交新的分析任务。",
  })[action] || "操作将记录在审计日志中。");
  select("#operation").reset();
  select("#confirm").showModal();
}
select("#cancel").onclick = () => select("#confirm").close();
select("#operation").onsubmit = async event => {
  event.preventDefault();
  const button = select("#operation .primary");
  button.disabled = true;
  try {
    await api("control", { action: command, otp: select("#operation").elements.otp.value });
    text("result", actions[command] + "请求已受理，请按实际服务状态确认结果。");
    select("#confirm").close();
    void openTab("overview");
  } catch (error) { text("controlError", reason(error)); }
  finally { button.disabled = false; select("#operation").reset(); }
};
