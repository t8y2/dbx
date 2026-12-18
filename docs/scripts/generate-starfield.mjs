// 生成 landing 星空图层：一张基准星图 + 两组高亮星点，供 CSS 做缓慢漂移与分层闪烁。
// 运行时没有 canvas 或 requestAnimationFrame，动画全部由合成层完成。
// 用法：node scripts/generate-starfield.mjs（可用 CHROME_PATH 指定 Chrome）。

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const outputDirectory = resolve(import.meta.dirname, "../public");
const logicalWidth = 1920;
const logicalHeight = 1200;
const STAR_DENSITY = 0.0013;
const MAX_STARS = 2600;
// 取一个固定的闪烁相位快照，让亮星保留原动画中的明暗差异。
const twinkleTimeSeconds = 3.7;
const ratios = [
  { suffix: "1920", pixelRatio: 1 },
  { suffix: "3840", pixelRatio: 2 },
];
const layers = [
  { key: "base", name: "starfield-base", alphaScale: 1 },
  { key: "twinkle-a", name: "starfield-twinkle-a", alphaScale: 1.35 },
  { key: "twinkle-b", name: "starfield-twinkle-b", alphaScale: 1.55 },
];

const chromeCandidates = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const chromePath = chromeCandidates.find((candidate) => existsSync(candidate));
if (!chromePath) {
  throw new Error("未找到 Chrome，请通过 CHROME_PATH 指定可执行文件");
}

function renderStarfieldInPage({ width, height, pixelRatio, timeSeconds, layer, alphaScale, starDensity, maxStars }) {
  const STAR_COLORS = ["255,255,255", "197,225,255", "139,213,255", "255,218,198"];
  const DIM_RADII = [0.55, 0.75, 0.95, 1.2];
  const BRIGHT_RADII = [1.45, 1.8, 2.15, 2.5];
  const BRIGHT_GLOWS = [5, 7, 9, 11];

  function createRandom(seed) {
    let state = seed >>> 0;
    return () => {
      state += 0x6d2b79f5;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function createStarSprite(star) {
    const size = Math.ceil((star.radius + star.glow) * 2 + 4);
    const sprite = document.createElement("canvas");
    sprite.width = Math.ceil(size * pixelRatio);
    sprite.height = Math.ceil(size * pixelRatio);
    const context = sprite.getContext("2d");
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.beginPath();
    context.fillStyle = `rgb(${star.color})`;
    context.shadowBlur = star.glow;
    context.shadowColor = `rgba(${star.color},0.75)`;
    context.arc(size / 2, size / 2, star.radius, 0, Math.PI * 2);
    context.fill();
    return { canvas: sprite, size };
  }

  const random = createRandom(0x51a2f17d);
  const count = Math.min(maxStars, Math.max(400, Math.round(width * height * starDensity)));
  const stars = Array.from({ length: count }, () => {
    const depth = random();
    const bright = random() > 0.94;
    const styleIndex = Math.floor(random() * 4);
    const speed = 0.8 + depth * 2.7;

    return {
      x: random() * width,
      y: random() * height,
      radius: bright ? BRIGHT_RADII[styleIndex] : DIM_RADII[styleIndex],
      alpha: bright ? 0.68 + random() * 0.26 : 0.24 + depth * 0.48,
      color: STAR_COLORS[Math.floor(random() * STAR_COLORS.length)],
      glow: bright ? BRIGHT_GLOWS[styleIndex] : 0,
      phase: random() * Math.PI * 2,
      twinkleSpeed: 0.45 + random() * 1.25,
    };
  });

  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * pixelRatio);
  canvas.height = Math.round(height * pixelRatio);
  const context = canvas.getContext("2d");
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.imageSmoothingEnabled = true;
  context.clearRect(0, 0, width, height);
  context.globalCompositeOperation = "screen";

  const offsets = [-1, 0, 1];
  stars.forEach((star, index) => {
    const inLayer =
      layer === "base" || (layer === "twinkle-a" ? index % 5 < 2 : layer === "twinkle-b" && index % 5 === 2);
    if (!inLayer) return;

    const sprite = createStarSprite(star);
    const pulse = 0.72 + Math.sin(star.phase + timeSeconds * star.twinkleSpeed) * 0.28;
    const alpha = Math.min(1, star.alpha * pulse * alphaScale);
    if (alpha < 0.01) return;
    context.globalAlpha = alpha;

    // 四边复制星点，让图片可无缝纵向平铺；横向复制避免边缘星点被裁断。
    for (const offsetX of offsets) {
      for (const offsetY of offsets) {
        context.drawImage(
          sprite.canvas,
          star.x - sprite.size / 2 + offsetX * width,
          star.y - sprite.size / 2 + offsetY * height,
          sprite.size,
          sprite.size,
        );
      }
    }
  });

  context.globalAlpha = 1;
  context.globalCompositeOperation = "source-over";
  return canvas.toDataURL("image/webp", 0.9);
}

const profileDirectory = mkdtempSync(join(tmpdir(), "dbx-starfield-"));
const chrome = spawn(
  chromePath,
  [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDirectory}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "about:blank",
  ],
  { stdio: "ignore" },
);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDevToolsPort() {
  const portFile = join(profileDirectory, "DevToolsActivePort");
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (existsSync(portFile)) {
      const [port] = readFileSync(portFile, "utf8").trim().split("\n");
      if (port) return Number(port);
    }
    await sleep(200);
  }
  throw new Error("Chrome DevTools 端口未就绪");
}

try {
  const port = await waitForDevToolsPort();
  let targets;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (targets.some((target) => target.type === "page")) break;
    } catch {
      // Chrome 还在启动
    }
    await sleep(200);
  }

  const page = targets?.find((target) => target.type === "page");
  if (!page) throw new Error("未找到 Chrome 页面目标");

  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let sequence = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = message.id && pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  });
  const send = (method, params = {}) =>
    new Promise((resolvePromise, reject) => {
      const id = (sequence += 1);
      pending.set(id, { resolve: resolvePromise, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  for (const ratio of ratios) {
    for (const layer of layers) {
      const result = await send("Runtime.evaluate", {
        expression: `(${renderStarfieldInPage.toString()})(${JSON.stringify({
          width: logicalWidth,
          height: logicalHeight,
          pixelRatio: ratio.pixelRatio,
          timeSeconds: twinkleTimeSeconds,
          layer: layer.key,
          alphaScale: layer.alphaScale,
          starDensity: STAR_DENSITY,
          maxStars: MAX_STARS,
        })})`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(JSON.stringify(result.exceptionDetails));
      }

      const base64 = result.result.value.replace(/^data:image\/webp;base64,/, "");
      const file = `${layer.name}-${ratio.suffix}.webp`;
      const data = Buffer.from(base64, "base64");
      writeFileSync(join(outputDirectory, file), data);
      console.log(`generated ${file} (${data.length} bytes)`);
    }
  }

  socket.close();
} finally {
  chrome.kill("SIGTERM");
  await sleep(500);
  rmSync(profileDirectory, { recursive: true, force: true });
}
