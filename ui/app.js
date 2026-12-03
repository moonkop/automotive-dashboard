"use strict";

const $ = (id) => document.getElementById(id);
const invoke = window.__TAURI__?.tauri?.invoke;
const c = { cyan: "#77f0d8", blue: "#8dbaff", amber: "#f6c992", pink: "#eab3d3", purple: "#bfa7fa" };

const sensors = {
  rpm: ["发动机转速", "rpm", 0, c.cyan],
  speed: ["车辆速度", "km/h", 0, c.blue],
  coolant: ["冷却液温度", "°C", 0, c.cyan],
  intake: ["进气温度", "°C", 0, c.blue],
  oil: ["机油温度", "°C", 1, c.amber],
  transmission: ["变速箱油温", "°C", 0, c.purple],
  manifold: ["进气歧管绝对压力", "kPa", 0, c.blue],
  ambient: ["环境温度", "°C", 0, c.cyan],
  battery: ["蓄电池电压", "V", 2, c.cyan],
  module_voltage: ["发动机控制单元电压", "V", 2, c.blue],
  pedal: ["加速踏板位置", "%", 1, c.pink],
  load: ["发动机负荷", "%", 1, c.blue],
  fuel: ["油箱液位", "%", 1, c.cyan],
  throttle: ["节气门开度", "%", 1, c.purple],
  battery_soc: ["蓄电池荷电状态", "%", 0, c.amber],
  wheel_fl: ["左前轮速", "km/h", 1, c.cyan],
  wheel_fr: ["右前轮速", "km/h", 1, c.cyan],
  wheel_rl: ["左后轮速", "km/h", 1, c.blue],
  wheel_rr: ["右后轮速", "km/h", 1, c.blue],
  steering: ["方向盘转角", "°", 1, c.purple],
};

const metricKeys = ["coolant", "oil", "transmission", "intake", "manifold", "battery", "ambient", "module_voltage", "pedal"];
const chassisKeys = ["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr", "steering"];
const quickKeys = ["load", "throttle", "fuel", "battery_soc"];
const trendKeys = ["rpm", "speed", "coolant", "oil", "module_voltage"];
const WINDOW_MS = 60000;
const states = {
  disconnected: "未连接", connecting: "连接中", waiting: "等待车辆",
  live: "实车在线", error: "连接异常", demo: "演示数据",
};
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const history = new Map();
const rows = new Map();
const cards = new Map();

let mode = invoke ? "vehicle" : "demo";
let profile = $("profile").value;
const extendedKeys = ["transmission", "battery", "battery_soc"];
let connection = { status: "disconnected", readings: {}, error: null };
let activePort = "";
let trendKey = "rpm";
let busy = false;
let generation = 0;
let actionError = "";
let timeOrigin = Date.now();
let drawQueued = false;

function element(tag, className, label) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label) node.textContent = label;
  return node;
}

function makeValue(tag, className, unit) {
  const root = element(tag, className);
  const value = element("span", "", "—");
  root.append(value, element("small", "", unit));
  return { root, value };
}

for (const key of quickKeys) {
  const [name, unit, , color] = sensors[key];
  const row = element("div", "quick-row");
  row.style.setProperty("--accent", color);
  const heading = element("div", "quick-name");
  const readout = makeValue("strong", "", unit);
  heading.append(element("span", "", name), readout.root);
  const track = element("div", "track");
  const bar = element("span");
  track.setAttribute("aria-hidden", "true");
  track.append(bar);
  row.append(heading, track);
  $("quick-list").append(row);
  rows.set(key, { element: row, value: readout.value, bar });
}

for (const [keys, parent] of [[metricKeys, $("metrics")], [chassisKeys, $("chassis-metrics")]]) {
  for (const key of keys) {
    const [name, unit, , color] = sensors[key];
    const card = element("article", "card metric");
    card.style.setProperty("--accent", color);
    const readout = makeValue("div", "metric-value", unit);
    const spark = element("canvas", "spark");
    spark.setAttribute("aria-hidden", "true");
    card.append(element("span", "metric-label", name), readout.root, spark);
    parent.append(card);
    cards.set(key, { element: card, value: readout.value, spark });
  }
}

for (const key of trendKeys) {
  const button = element("button", "", { rpm: "转速", speed: "车速", coolant: "冷却液", oil: "机油", module_voltage: "电压" }[key]);
  button.type = "button";
  button.setAttribute("aria-pressed", String(key === trendKey));
  button.addEventListener("click", () => {
    trendKey = key;
    for (const tab of $("trend-tabs").children) tab.setAttribute("aria-pressed", String(tab === button));
    render();
  });
  $("trend-tabs").append(button);
}

for (const button of document.querySelectorAll(".nav-link")) {
  button.addEventListener("click", () => {
    for (const other of document.querySelectorAll(".nav-link")) {
      other.classList.toggle("active", other === button);
      if (other === button) other.setAttribute("aria-current", "location");
      else other.removeAttribute("aria-current");
    }
    $(button.dataset.section).scrollIntoView({ block: "start" });
  });
}
document.querySelector(".nav-link.active").setAttribute("aria-current", "location");

function stash(readings, now) {
  for (const [key, reading] of Object.entries(readings)) {
    if (!sensors[key] || !Number.isFinite(reading.value) || !Number.isFinite(reading.at)) continue;
    const list = history.get(key) ?? [];
    if (list.at(-1)?.at !== reading.at) list.push(reading);
    history.set(key, list);
  }
  for (const list of history.values()) {
    while (list.length && list[0].at < now - WINDOW_MS - 3000) list.shift();
  }
}

function liveValue(key) {
  const reading = connection.readings[key];
  if (!reading || !Number.isFinite(reading.value)) return null;
  if (mode === "vehicle") {
    const ttl = ["rpm", "speed", "steering"].includes(key) ? 2600 : 6500;
    if (connection.status !== "live" || Date.now() - reading.at > ttl) return null;
  }
  return reading.value;
}

function format(key, value) {
  if (value === null) return "—";
  return value.toLocaleString("zh-CN", {
    minimumFractionDigits: sensors[key][2],
    maximumFractionDigits: sensors[key][2],
    useGrouping: key === "rpm",
  });
}

function showPanel(open) {
  $("connections").hidden = !open;
  $("connection").setAttribute("aria-expanded", String(open));
  if (open && invoke) void refreshPorts();
}

async function refreshPorts() {
  if (!invoke) return [];
  try {
    const ports = await invoke("ports");
    const prior = $("ports").value || activePort;
    $("ports").replaceChildren();
    if (!ports.length) {
      const empty = new Option("未找到 USB 串口", "");
      empty.disabled = true;
      $("ports").append(empty);
    } else {
      for (const port of ports) $("ports").append(new Option(port.replace("/dev/cu.", ""), port));
      if (ports.includes(prior)) $("ports").value = prior;
    }
    updateControls();
    return ports;
  } catch (error) {
    actionError = String(error);
    render();
    return [];
  }
}

async function start(port) {
  if (!invoke || !port || busy) return;
  busy = true;
  generation++;
  actionError = "";
  history.clear();
  connection = { status: "connecting", readings: {}, error: null };
  activePort = port;
  render();
  try {
    await invoke("connect", { port, profile });
  } catch (error) {
    connection = { status: "error", readings: {}, error: String(error) };
  } finally {
    busy = false;
    render();
  }
}

async function stop() {
  if (!invoke || busy) return;
  busy = true;
  generation++;
  actionError = "";
  updateControls();
  try {
    await invoke("disconnect");
    connection = { status: "disconnected", readings: {}, error: null };
    history.clear();
  } catch (error) {
    actionError = String(error);
  } finally {
    busy = false;
    render();
  }
}

$("connection").addEventListener("click", () => showPanel($("connections").hidden));
$("close-connections").addEventListener("click", () => {
  showPanel(false);
  $("connection").focus();
});
$("refresh").addEventListener("click", refreshPorts);
$("ports").addEventListener("change", updateControls);
$("profile").addEventListener("change", () => {
  profile = $("profile").value;
  render();
});
$("toggle-link").addEventListener("click", async () => {
  if (isConnected()) {
    await stop();
  } else {
    if (mode === "demo") {
      mode = "vehicle";
      history.clear();
    }
    await start($("ports").value);
  }
});
$("mode").addEventListener("click", async () => {
  if (!invoke || busy) return;
  if (mode === "vehicle") {
    await stop();
    if (actionError) return;
    mode = "demo";
    showPanel(false);
    seedDemo();
    render();
  } else {
    mode = "vehicle";
    connection = { status: "disconnected", readings: {}, error: null };
    history.clear();
    render();
    const ports = await refreshPorts();
    if (ports.length === 1) await start(ports[0]);
    else showPanel(true);
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("connections").hidden) {
    showPanel(false);
    $("connection").focus();
  }
});

function isConnected() {
  return mode === "vehicle" && ["live", "connecting", "waiting"].includes(connection.status);
}

function updateControls() {
  const status = mode === "demo" ? "demo" : connection.status;
  $("connection").dataset.status = status;
  $("status").textContent = states[status] || states.error;
  $("mode").textContent = mode === "demo" ? (invoke ? "切换实车" : "演示模式") : "演示模式";
  $("mode").disabled = !invoke || busy;
  const linked = isConnected();
  $("ports").disabled = !invoke || busy || linked;
  $("profile").disabled = !invoke || busy || linked;
  $("refresh").disabled = !invoke || busy || linked;
  $("toggle-link").textContent = linked ? "断开连接" : "连接车辆";
  $("toggle-link").disabled = !invoke || busy || (!linked && !$("ports").value);
  const descriptions = {
    live: "CANable 已连接，车辆正在回应。",
    waiting: "USB 已连接。请确认车辆点火处于 ON 并检查 OBD 线。",
    connecting: "正在打开串口并读取车辆数据。",
    disconnected: "连接 CANable 后选择 USB 串口。",
    demo: invoke ? "当前显示模拟数据。选择串口可连接实车。" : "浏览器预览使用模拟数据。实车连接在 macOS 客户端中可用。",
    error: "请检查串口连接，然后重试。",
  };
  $("connection-message").textContent = actionError || connection.error || descriptions[status];
  const notice = actionError || (status === "error" ? (connection.error || descriptions.error) : status === "waiting" ? descriptions.waiting : "");
  $("notice").textContent = notice;
  $("notice").hidden = !notice;
}

function render() {
  updateControls();
  const extended = mode === "demo" || profile === "audi_a5";
  $("vehicle-profile").textContent = mode === "demo" ? "汽车仪表盘" : profile === "audi_a5" ? "Audi A5 扩展" : "通用 OBD-II";
  $("chassis").hidden = !extended;
  const chassisNav = document.querySelector('[data-section="chassis"]');
  if (!extended && chassisNav.classList.contains("active")) {
    chassisNav.classList.remove("active");
    chassisNav.removeAttribute("aria-current");
    const dashboardNav = document.querySelector('[data-section="dashboard"]');
    dashboardNav.classList.add("active");
    dashboardNav.setAttribute("aria-current", "location");
  }
  chassisNav.hidden = !extended;
  for (const key of extendedKeys) (rows.get(key) || cards.get(key)).element.hidden = !extended;
  for (const key of ["rpm", "speed"]) $("gauge-" + key).textContent = format(key, liveValue(key));
  for (const [key, row] of rows) {
    const value = liveValue(key);
    row.value.textContent = format(key, value);
    row.bar.style.width = Math.max(0, Math.min(100, value ?? 0)) + "%";
  }
  for (const [key, card] of cards) card.value.textContent = format(key, liveValue(key));

  const latest = Math.max(0, ...Object.values(connection.readings).map((reading) => reading.at));
  const current = (mode === "demo" || connection.status === "live") && latest > 0
    ? clock.format(latest)
    : "";
  $("updated").textContent = current ? "最后更新 " + current : "等待数据";
  $("updated").parentElement.toggleAttribute("data-active", Boolean(current));
  $("trend-label").textContent = sensors[trendKey][0];
  const currentTrend = liveValue(trendKey);
  $("trend-value").textContent = currentTrend === null ? "—" : format(trendKey, currentTrend) + " " + sensors[trendKey][1];
  queueDraw();
}

function queueDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    for (const key of ["rpm", "speed"]) drawGauge(key, liveValue(key));
    for (const [key, { spark }] of cards) drawSpark(key, spark);
    drawTrend();
  });
}

function canvas2d(canvas) {
  const scale = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return null;
  const width = Math.round(w * scale);
  const height = Math.round(h * scale);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function drawGauge(key, value) {
  const surface = canvas2d($(key + "-gauge"));
  if (!surface) return;
  const { ctx, w, h } = surface;
  const max = key === "rpm" ? 8000 : 240;
  const increment = key === "rpm" ? 2000 : 60;
  const accent = sensors[key][3];
  const cx = w * .5;
  const cy = h * .60;
  const r = Math.min(w * .405, h * .5);
  const startAngle = Math.PI * .79;
  const sweep = Math.PI * 1.42;

  function arc(radius, start, end, color, width) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, start, end);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }

  ctx.lineCap = "round";
  arc(r, startAngle, startAngle + sweep, "#31404a", 6);
  arc(r * .76, startAngle, startAngle + sweep, "#344651", 1);
  if (key === "rpm") arc(r, startAngle + sweep * .77, startAngle + sweep, "#87434c", 5);
  if (value !== null) {
    const fraction = Math.min(1, Math.max(0, value / max));
    const angle = startAngle + sweep * fraction;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 11;
    if (fraction > 0) arc(r, startAngle, angle, accent, 5);
    ctx.beginPath();
    ctx.arc(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r, 4, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.shadowBlur = 0;
  }

  ctx.font = "10px Menlo, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i <= 20; i++) {
    const major = i % 5 === 0;
    const angle = startAngle + sweep * i / 20;
    const x = Math.cos(angle);
    const y = Math.sin(angle);
    ctx.beginPath();
    ctx.moveTo(cx + x * r * .87, cy + y * r * .87);
    ctx.lineTo(cx + x * r * (major ? .79 : .82), cy + y * r * (major ? .79 : .82));
    ctx.strokeStyle = major ? "#798e98" : "#4a5b66";
    ctx.lineWidth = major ? 1.4 : 1;
    ctx.stroke();
    if (major) {
      ctx.fillStyle = "#a4b4c1";
      const tick = i / 5 * increment;
      ctx.fillText(String(key === "rpm" ? tick / 1000 : tick), cx + x * r * .65, cy + y * r * .65);
    }
  }
}

function drawSpark(key, canvas) {
  const surface = canvas2d(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  const data = (history.get(key) ?? []).slice(-14);
  if (data.length < 2) return;
  const values = data.map((point) => point.value);
  const min = Math.min(...values);
  const range = Math.max(...values) - min;
  ctx.beginPath();
  data.forEach(({ value }, i) => {
    const x = 2 + i / (data.length - 1) * (w - 5);
    const y = range ? h - 4 - (value - min) / range * (h - 10) : h * .55;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = sensors[key][3];
  ctx.lineWidth = 1.25;
  ctx.lineJoin = "round";
  ctx.stroke();
}

function drawTrend() {
  const canvas = $("trend-chart");
  const surface = canvas2d(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  const now = Date.now();
  const points = (history.get(trendKey) ?? []).filter(({ at }) => at >= now - WINDOW_MS);
  $("chart-empty").hidden = points.length > 0;
  const bounds = { rpm: [0, 4000], speed: [0, 120], coolant: [0, 120], oil: [0, 120], module_voltage: [8, 16] };
  const [low, high] = bounds[trendKey];
  const values = points.map((point) => point.value);
  const min = Math.min(low, ...values);
  const max = Math.max(high, ...values);
  const left = 43;
  const right = w - 12;
  const bottom = h - 21;
  const top = 9;
  const x = (at) => left + (at - (now - WINDOW_MS)) / WINDOW_MS * (right - left);
  const y = (v) => bottom - (v - min) / (max - min) * (bottom - top);
  ctx.font = "10px Menlo, monospace";
  ctx.strokeStyle = "#2b3641";
  ctx.fillStyle = "#90a1ae";
  ctx.lineWidth = 1;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4;
    const line = y(v);
    ctx.beginPath();
    ctx.moveTo(left, line);
    ctx.lineTo(right, line);
    ctx.stroke();
    ctx.fillText(String(Math.round(v * 10) / 10), left - 7, line);
  }
  ctx.textBaseline = "top";
  for (let i = 0; i <= 4; i++) {
    const at = now - (4 - i) * 15000;
    const pos = x(at);
    ctx.beginPath();
    ctx.moveTo(pos, top);
    ctx.lineTo(pos, bottom);
    ctx.stroke();
    ctx.textAlign = i === 4 ? "right" : i === 0 ? "left" : "center";
    ctx.fillText(i === 4 ? "现在" : "-" + (4 - i) * 15 + "s", pos, bottom + 6);
  }
  if (!points.length) return;

  const accent = sensors[trendKey][3];
  let segment = [];
  function drawSegment(part) {
    if (!part.length) return;
    const first = part[0];
    const last = part.at(-1);
    if (part.length === 1) {
      ctx.beginPath();
      ctx.arc(x(last.at), y(last.value), 3, 0, Math.PI * 2);
      ctx.fillStyle = accent;
      ctx.fill();
      return;
    }
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, accent + "4D");
    gradient.addColorStop(1, accent + "08");
    const line = new Path2D();
    line.moveTo(x(first.at), y(first.value));
    for (const point of part.slice(1)) line.lineTo(x(point.at), y(point.value));
    const area = new Path2D(line);
    area.lineTo(x(last.at), bottom);
    area.lineTo(x(first.at), bottom);
    area.closePath();
    ctx.fillStyle = gradient;
    ctx.fill(area);
    ctx.lineJoin = "round";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.stroke(line);
  }
  for (const point of points) {
    if (segment.length && point.at - segment.at(-1).at > 4500) {
      drawSegment(segment);
      segment = [];
    }
    segment.push(point);
  }
  drawSegment(segment);
}

function demoValues(at) {
  const s = (at - timeOrigin) / 1000;
  const wave = (rate, offset = 0) => Math.sin(s * rate + offset);
  const speed = Math.max(0, 64 + 18 * wave(.25) + 5 * wave(.87, 1));
  return {
    rpm: 2030 + 530 * wave(.49) + 205 * wave(1.3),
    speed, coolant: 89 + 2 * wave(.1), oil: 84 + 2 * wave(.09, .9),
    transmission: 57 + 1.8 * wave(.13), intake: 24 + wave(.21),
    manifold: 99 + 20 * wave(.46, .7), ambient: 21 + .25 * wave(.15),
    battery: 13.86 + .16 * wave(.89), module_voltage: 13.74 + .13 * wave(.84),
    pedal: 22 + 12 * wave(.52), load: 42 + 15 * wave(.43), fuel: 64.1 - .15 * wave(.025),
    throttle: 31 + 13 * wave(.56), battery_soc: 78, wheel_fl: speed + .5 * wave(.63),
    wheel_fr: speed + .3 * wave(.63, 1.2), wheel_rl: speed + .2 * wave(.54),
    wheel_rr: speed + .3 * wave(.49), steering: 5.6 + 11 * wave(.35),
  };
}

function demoSnapshot(at) {
  const readings = Object.fromEntries(Object.entries(demoValues(at)).map(([key, value]) => [key, { value, at }]));
  return { status: "demo", readings, error: null };
}

function seedDemo() {
  timeOrigin = Date.now();
  history.clear();
  for (let i = 40; i > 0; i--) {
    const sample = demoSnapshot(timeOrigin - i * 1300);
    stash(sample.readings, timeOrigin);
  }
  connection = demoSnapshot(timeOrigin);
  stash(connection.readings, timeOrigin);
}

async function tick() {
  const now = Date.now();
  const token = generation;
  if (mode === "demo") {
    connection = demoSnapshot(now);
  } else if (invoke && !busy) {
    try {
      const snap = await invoke("snapshot");
      if (token !== generation || mode !== "vehicle") return;
      connection = snap;
    } catch (error) {
      if (token !== generation || mode !== "vehicle") return;
      connection = { status: "error", readings: {}, error: String(error) };
    }
  }
  stash(connection.readings, now);
  render();
}

const observer = new ResizeObserver(queueDraw);
for (const canvas of document.querySelectorAll("canvas")) observer.observe(canvas);

async function run() {
  if (mode === "demo") {
    seedDemo();
  } else {
    const ports = await refreshPorts();
    if (ports.length === 1) await start(ports[0]);
  }
  render();
  async function poll() {
    try {
      await tick();
    } finally {
      setTimeout(poll, 240);
    }
  }
  void poll();
}

void run();
