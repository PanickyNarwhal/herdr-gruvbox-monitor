// Live line-graph monitor for CPU, RAM, VRAM, GPU, and Shared GPU RAM.
// Colors follow the theme's ANSI slots (in Gruvbox Dark: Obsidian H1-H5 red, yellow, green, aqua, blue).

import { View, div, PathBuilder, Background } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, window as appWindow, checking } from "herdr";

const HISTORY = 48;
const POLL_MS = 2000;
const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

const METRICS = [
  { key: "cpu", label: "CPU", colorKey: "ansi1", fallback: "#cc241d" },
  { key: "ram", label: "RAM", colorKey: "ansi3", fallback: "#d79921" },
  { key: "vram", label: "VRAM", colorKey: "ansi2", fallback: "#98971a" },
  { key: "gpu", label: "GPU", colorKey: "ansi6", fallback: "#689d6a" },
  { key: "shared", label: "SHARED", colorKey: "ansi4", fallback: "#458588" },
];

const COUNTERS = [
  "\\Processor(_Total)\\% Processor Time",
  "\\Memory\\Available MBytes",
  "\\GPU Adapter Memory(*)\\Dedicated Usage",
  "\\GPU Adapter Memory(*)\\Shared Usage",
];

const clampPct = (n) => (Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null);
const withAlpha = (hex, aa) => (typeof hex === "string" && hex.startsWith("#") ? `${hex.slice(0, 7)}${aa}` : hex);

function fmtCompactPair(usedBytes, totalBytes) {
  if (!Number.isFinite(usedBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return "";
  const u = usedBytes / GIB;
  const t = totalBytes / GIB;
  const uStr = u.toFixed(1);
  const tStr = t >= 10 ? Math.round(t).toString() : t.toFixed(1);
  return `${uStr}/${tStr}G`;
}

function parseCsvCells(line) {
  const matches = line.match(/"([^"]*)"/g);
  return matches ? matches.map((s) => s.slice(1, -1)) : [];
}

function parseTypeperf(stdout) {
  const lines = (stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const headIdx = lines.findIndex((l) => l.startsWith('"(PDH-CSV'));
  if (headIdx < 0 || headIdx + 1 >= lines.length) return null;
  const headers = parseCsvCells(lines[headIdx]);
  const values = parseCsvCells(lines[headIdx + 1]);
  if (headers.length < 2 || values.length < 2) return null;

  let cpu = null;
  let availMB = null;
  let dedicatedBytes = 0;
  let hasDedicated = false;
  let sharedBytes = 0;
  let hasShared = false;

  for (let i = 1; i < Math.min(headers.length, values.length); i++) {
    const h = headers[i].toLowerCase();
    const v = Number(values[i]);
    if (!Number.isFinite(v) || v < 0) continue;
    if (h.includes("% processor time") || h.includes("% processor utility")) {
      cpu = clampPct(v);
    } else if (h.includes("available mbytes")) {
      availMB = v;
    } else if (h.includes("\\dedicated usage")) {
      dedicatedBytes += v;
      hasDedicated = true;
    } else if (h.includes("\\shared usage")) {
      sharedBytes += v;
      hasShared = true;
    }
  }

  return {
    cpu,
    availMB,
    dedicatedBytes: hasDedicated ? dedicatedBytes : null,
    sharedBytes: hasShared ? sharedBytes : null,
  };
}

function parseNvidiaSmi(stdout) {
  const lines = (stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  let maxGpu = null;
  let usedMiB = 0;
  let totalMiB = 0;
  for (const line of lines) {
    const parts = line.split(",").map((s) => Number(s.trim()));
    if (parts.length < 3) continue;
    const [util, used, total] = parts;
    if (Number.isFinite(util)) maxGpu = maxGpu === null ? util : Math.max(maxGpu, util);
    if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
      usedMiB += used;
      totalMiB += total;
    }
  }
  if (maxGpu === null && totalMiB <= 0) return null;
  return {
    gpu: clampPct(maxGpu),
    vramUsedBytes: totalMiB > 0 ? usedMiB * MIB : null,
    vramTotalBytes: totalMiB > 0 ? totalMiB * MIB : null,
    vramPct: totalMiB > 0 ? clampPct((usedMiB / totalMiB) * 100) : null,
  };
}

const pctCoord = (n) => `${n.toFixed(2)}%`;

function buildLinePaths(samples) {
  const pts = [];
  const denom = Math.max(1, samples.length - 1);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (v == null) continue;
    const x = (i / denom) * 100;
    const y = 92 - (v / 100) * 84;
    pts.push([x, y]);
  }
  if (!pts.length) return null;

  // Duplicate a single initial sample slightly to the left so a line is visible immediately.
  const drawPts = pts.length === 1 ? [[Math.max(0, pts[0][0] - 3), pts[0][1]], pts[0]] : pts;

  const line = PathBuilder.stroke(1.75);
  line.move_to(pctCoord(drawPts[0][0]), pctCoord(drawPts[0][1]));
  for (let i = 1; i < drawPts.length; i++) {
    line.line_to(pctCoord(drawPts[i][0]), pctCoord(drawPts[i][1]));
  }

  const area = PathBuilder.fill();
  area.move_to(pctCoord(drawPts[0][0]), "100%");
  for (let i = 0; i < drawPts.length; i++) {
    area.line_to(pctCoord(drawPts[i][0]), pctCoord(drawPts[i][1]));
  }
  area.line_to(pctCoord(drawPts[drawPts.length - 1][0]), "100%");
  area.close();

  return {
    line: line.build(),
    area: area.build(),
    lastY: drawPts[drawPts.length - 1][1],
  };
}

export default class SysMonitor extends View {
  init(_props, cx) {
    this.history = Object.fromEntries(METRICS.map((m) => [m.key, Array(HISTORY).fill(null)]));
    this.current = { cpu: null, ram: null, vram: null, gpu: null, shared: null };
    this.meta = {
      totalRamBytes: null,
      ramUsedBytes: null,
      vramUsedBytes: null,
      vramTotalBytes: null,
      sharedUsedBytes: null,
      sharedCapBytes: null,
      gpuName: null,
    };
    this.inFlight = false;
    this.hasNvidia = true;
    this.timerActive = false;

    if (checking()) return;
    this.startLoop(cx);
  }

  startLoop(cx) {
    if (this.timerActive) return;
    this.timerActive = true;
    cx.spawn(async (cx) => {
      await this.probeHardware();
      await this.sample(cx);
    });
    cx.timer.every(POLL_MS, (cx) => {
      if (appWindow()?.visible === false) return;
      this.sample(cx);
    });
  }

  async probeHardware() {
    const [ramRes, gpuRes] = await Promise.allSettled([
      exec("node", ["-e", "console.log(require('os').totalmem())"], { timeout: 4000 }),
      exec("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { timeout: 4000 }),
    ]);
    if (ramRes.status === "fulfilled" && ramRes.value.code === 0) {
      const bytes = Number(ramRes.value.stdout.trim());
      if (Number.isFinite(bytes) && bytes > 0) {
        this.meta.totalRamBytes = bytes;
        this.meta.sharedCapBytes = bytes / 2;
      }
    }
    if (gpuRes.status === "fulfilled" && gpuRes.value.code === 0) {
      const name = gpuRes.value.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (name) this.meta.gpuName = name;
    } else {
      this.hasNvidia = false;
    }
  }

  sample(cx) {
    if (this.inFlight) return;
    this.inFlight = true;
    cx.spawn(async (cx) => {
      try {
        if (!this.meta.totalRamBytes) await this.probeHardware();

        const tasks = [
          exec("typeperf", ["-sc", "1", ...COUNTERS], { timeout: 6000 }),
        ];
        if (this.hasNvidia) {
          tasks.push(
            exec("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"], { timeout: 5000 }),
          );
        }

        const results = await Promise.allSettled(tasks);
        const tp = results[0]?.status === "fulfilled" ? parseTypeperf(results[0].value.stdout) : null;
        const nv = results[1]?.status === "fulfilled" && results[1].value.code === 0
          ? parseNvidiaSmi(results[1].value.stdout)
          : null;

        let cpu = tp?.cpu ?? null;
        let ram = null;
        let vram = nv?.vramPct ?? null;
        let gpu = nv?.gpu ?? null;
        let shared = null;

        const totalRam = this.meta.totalRamBytes;
        if (totalRam && tp?.availMB != null) {
          const used = Math.max(0, totalRam - tp.availMB * MIB);
          this.meta.ramUsedBytes = used;
          ram = clampPct((used / totalRam) * 100);
        }

        if (nv?.vramUsedBytes != null && nv?.vramTotalBytes != null) {
          this.meta.vramUsedBytes = nv.vramUsedBytes;
          this.meta.vramTotalBytes = nv.vramTotalBytes;
        } else if (tp?.dedicatedBytes != null) {
          this.meta.vramUsedBytes = tp.dedicatedBytes;
        }

        if (tp?.sharedBytes != null) {
          this.meta.sharedUsedBytes = tp.sharedBytes;
          if (this.meta.sharedCapBytes) {
            shared = clampPct((tp.sharedBytes / this.meta.sharedCapBytes) * 100);
          }
        }

        const next = { cpu, ram, vram, gpu, shared };
        this.current = next;
        for (const m of METRICS) {
          const arr = this.history[m.key];
          arr.push(next[m.key]);
          if (arr.length > HISTORY) arr.shift();
        }
        cx.notify();
      } finally {
        this.inFlight = false;
      }
    });
  }

  detailText(key) {
    if (key === "ram") return fmtCompactPair(this.meta.ramUsedBytes, this.meta.totalRamBytes);
    if (key === "vram") return fmtCompactPair(this.meta.vramUsedBytes, this.meta.vramTotalBytes);
    if (key === "shared") return fmtCompactPair(this.meta.sharedUsedBytes, this.meta.sharedCapBytes);
    return "";
  }

  tooltipFor(m) {
    const val = this.current[m.key];
    const pct = val == null ? "–" : `${val}%`;
    const hist = this.history[m.key].filter((v) => v != null);
    const peak = hist.length ? ` · peak ${Math.max(...hist)}%` : "";
    if (m.key === "cpu") return `CPU: ${pct}${peak}`;
    if (m.key === "ram") {
      const pair = fmtCompactPair(this.meta.ramUsedBytes, this.meta.totalRamBytes);
      return `RAM: ${pct}${pair ? ` (${pair})` : ""}${peak}`;
    }
    if (m.key === "vram") {
      const pair = fmtCompactPair(this.meta.vramUsedBytes, this.meta.vramTotalBytes);
      const gpu = this.meta.gpuName ? ` · ${this.meta.gpuName}` : "";
      return `VRAM: ${pct}${pair ? ` (${pair})` : ""}${peak}${gpu}`;
    }
    if (m.key === "gpu") {
      const gpu = this.meta.gpuName ? ` (${this.meta.gpuName})` : "";
      return `GPU${gpu}: ${pct}${peak}`;
    }
    const pair = fmtCompactPair(this.meta.sharedUsedBytes, this.meta.sharedCapBytes);
    return `Shared GPU RAM: ${pct}${pair ? ` (${pair})` : ""}${peak}`;
  }

  graphRow(t, m) {
    const color = t[m.colorKey] ?? m.fallback;
    const val = this.current[m.key];
    const pctText = val == null ? "–" : `${val}%`;
    const detail = this.detailText(m.key);
    const built = buildLinePaths(this.history[m.key]);
    const areaFill = Background.linear_gradient(180, withAlpha(color, "40"), withAlpha(color, "04"));

    return v_flex()
      .id(`mon-${m.key}`)
      .flex_1()
      .min_h(34)
      .gap(3)
      .tooltip(this.tooltipFor(m))
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .h(14)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(div().size(6).rounded(3).bg(color).flex_none())
              .child(div().text_size(11).font_semibold().text_color(color).child(m.label)),
          )
          .child(
            h_flex()
              .items_center()
              .gap(8)
              .font_family("Geist Mono")
              .text_size(11)
              .when(Boolean(detail), (el) => el.child(div().text_color(t.dim).child(detail)))
              .child(div().w(30).text_right().font_semibold().text_color(val == null ? t.dim : t.foreground).child(pctText)),
          ),
      )
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(16)
          .w_full()
          .rounded(4)
          .bg(t.chrome)
          .border(1)
          .border_color(t.border)
          .overflow_hidden()
          .child(div().absolute().left(0).right(0).top("50%").h(1).bg(withAlpha(t.border, "66")))
          .when(Boolean(built), (el) =>
            el
              .child(window.paint_path(built.area, areaFill).absolute().inset(0))
              .child(window.paint_path(built.line, color).absolute().inset(0)),
          ),
      );
  }

  render(cx) {
    const t = theme();
    if (!checking() && !this.timerActive) this.startLoop(cx);

    return v_flex()
      .id("sys-monitor")
      .size_full()
      .px(12)
      .py(10)
      .gap(7)
      .bg(t.background)
      .on_click((_e, cx) => {
        if (!checking()) this.sample(cx);
      })
      .children(METRICS.map((m) => this.graphRow(t, m)));
  }
}
