import styles from "./composerSnow.css?inline";
import { makeIceTexture, paintIce } from "./composerIce.ts";

const skyHeight = 115;
const fallDistance = 62;
const snowfieldGutter = 32;
const gravity = 235;
const slidingFriction = 0.24;
const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);

function layer(className: string) {
  const canvas = document.createElement("canvas");
  canvas.className = className;
  canvas.setAttribute("aria-hidden", "true");
  return canvas;
}

function fit(canvas: HTMLCanvasElement, width: number, height: number) {
  const scale = Math.min(window.devicePixelRatio, 2);
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  return ctx;
}

// 背风位置留住更多的雪。裸露的小缺口长期只留薄霜，雪堆之间始终有高低差。
function snowRetention(count: number) {
  const retention = new Float32Array(count).fill(0.18);
  const edgeWidth = 7;
  let start = edgeWidth - 2;
  while (start < count - edgeWidth) {
    const length = Math.round(rand(14, 29));
    const peak = rand(4.4, 10.2);
    const crest = rand(0.32, 0.65);
    for (let i = 0; i <= length && start + i < count; i++) {
      const fraction = i / length;
      const slope = fraction < crest ? fraction / crest : (1 - fraction) / (1 - crest);
      const rounded = (0.5 - 0.5 * Math.cos(Math.PI * slope)) ** 0.82;
      retention[start + i] = Math.max(retention[start + i], peak * rounded);
    }
    start += length + Math.round(rand(-3, 6));
  }
  // 圆角仍能堆出足够的雪，沿斜面失稳后滑落。
  for (let i = 0; i < edgeWidth; i++) {
    const height = 7.1 * (0.5 + 0.5 * Math.cos((i / edgeWidth) * Math.PI));
    retention[i] = Math.max(retention[i], height);
    retention[count - 1 - i] = Math.max(retention[count - 1 - i], height);
  }
  return retention;
}

type Brush = { x: number; y: number; dx: number; dy: number; speed: number };

function brushDistance(brush: Brush, x: number, y: number) {
  const fromX = x - (brush.x - brush.dx);
  const fromY = y - (brush.y - brush.dy);
  const along = (fromX * brush.dx + fromY * brush.dy) / (brush.dx ** 2 + brush.dy ** 2);
  const nearest = Math.max(0, Math.min(1, along));
  return Math.hypot(fromX - brush.dx * nearest, fromY - brush.dy * nearest);
}

function freeze(surface: HTMLElement) {
  const field = layer("t3-snowfield"),
    rim = layer("t3-frozen-rim");
  surface.append(rim, field);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let width = 0,
    height = 0,
    ctx: CanvasRenderingContext2D;
  // 按归一化横坐标保存积雪，输入框缩放时保留已有雪形。
  const depth = new Float32Array(220);
  const retention = snowRetention(depth.length);
  const grains = Array.from({ length: 58 }, () => ({
    sample: Math.round(rand(0, depth.length - 1)),
    level: rand(0.17, 0.9),
    radius: rand(0.16, 0.44),
    opacity: rand(0.12, 0.36),
  }));
  const corners = [makeIceTexture(0.7), makeIceTexture(1)];
  let radius = 16;
  let nextSlide = 0;
  const slides: {
    shape: Path2D;
    side: -1 | 1;
    angle: number;
    rotation: number;
    speed: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    spin: number;
    airborne: boolean;
  }[] = [];

  const floor = skyHeight - 2;
  const shoulderAngle = (distance: number) =>
    Math.asin(Math.max(0, Math.min(1, 1 - distance / radius)));
  const surfaceY = (x: number) =>
    floor + radius * (1 - Math.cos(shoulderAngle(Math.min(x, width - x))));
  const thickness = (bin: number) =>
    depth[bin] * Math.min(1, bin * 0.8, (depth.length - 1 - bin) * 0.8);

  // 只从圆角上失稳的积雪取下一段，雪片的上下轮廓分别对应雪脊与剩下的断口。
  function release(peak: number, angle: number, pitch: number, inset: number) {
    const x = inset + peak * pitch;
    const y = surfaceY(x);
    const side = x < width / 2 ? -1 : 1;
    const shape = new Path2D();
    const reach = Math.min(5, Math.max(2, Math.round(14 / pitch)));
    const start = Math.max(0, peak - reach);
    const end = Math.min(depth.length - 1, peak + reach);
    const removedFraction = rand(0.65, 0.82);
    for (let k = start; k <= end; k++) {
      const sampleX = inset + k * pitch;
      const top = surfaceY(sampleX) - thickness(k) - y;
      if (k === start) shape.moveTo(sampleX - x, top);
      else shape.lineTo(sampleX - x, top);
      const taper = Math.sin((Math.PI * (k - start)) / (end - start));
      depth[k] *= 1 - taper * removedFraction;
    }
    for (let k = end; k >= start; k--) {
      const sampleX = inset + k * pitch;
      shape.lineTo(sampleX - x, surfaceY(sampleX) - thickness(k) - y);
    }
    shape.closePath();
    slides.push({
      shape,
      side,
      angle,
      rotation: 0,
      speed: 0,
      x,
      y,
      vx: 0,
      vy: 0,
      spin: 0,
      airborne: false,
    });
    nextSlide = clock + rand(2, 3.8);
  }

  function advanceSlide(slide: (typeof slides)[number], dt: number) {
    if (slide.airborne) {
      slide.x += slide.vx * dt;
      slide.y += slide.vy * dt + (gravity * dt * dt) / 2;
      slide.vy += gravity * dt;
      slide.rotation += slide.spin * dt;
      return;
    }
    // 沿圆角切线积分。支持力降至零时，雪片带着离开边缘那一刻的切向速度进入自由落体。
    const normal = gravity * Math.cos(slide.angle) - slide.speed ** 2 / radius;
    if (normal <= 0) {
      slide.airborne = true;
      slide.vx = slide.side * slide.speed * Math.cos(slide.angle);
      slide.vy = slide.speed * Math.sin(slide.angle);
      slide.spin = (slide.side * slide.speed) / radius;
      return;
    }
    const acceleration = gravity * Math.sin(slide.angle) - slidingFriction * normal;
    slide.speed = Math.max(0, slide.speed + acceleration * dt);
    const turn = Math.min(Math.PI / 2 - slide.angle, (slide.speed * dt) / radius);
    slide.angle += turn;
    slide.rotation += slide.side * turn;
    const distance = radius * (1 - Math.sin(slide.angle));
    slide.x = slide.side < 0 ? distance : width - distance;
    slide.y = floor + radius * (1 - Math.cos(slide.angle));
  }

  const powder: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    radius: number;
    age: number;
    life: number;
  }[] = [];
  let recentPointer: PointerEvent | undefined;
  let previousPointer: PointerEvent | undefined;
  const trackPointer = (event: PointerEvent) => {
    if (event.pointerType === "mouse") recentPointer = event;
  };

  // 读取相邻两帧的移动路径，支持快速扫过；动画层不接管原本的点击和拖选。
  function readBrush(): Brush | undefined {
    if (!recentPointer) return;
    const current = recentPointer;
    const previous = previousPointer;
    recentPointer = undefined;
    previousPointer = current;
    if (!previous || current.timeStamp - previous.timeStamp > 110) return;
    const dx = current.clientX - previous.clientX;
    const dy = current.clientY - previous.clientY;
    const speed = Math.hypot(dx, dy);
    if (speed < 2 || speed > 160) return;
    const bounds = surface.getBoundingClientRect();
    const x = current.clientX - bounds.left;
    const y = current.clientY - bounds.top + skyHeight - 3;
    if (Math.max(x, x - dx) < -20 || Math.min(x, x - dx) > width + 20) return;
    if (Math.max(y, y - dy) < 0 || Math.min(y, y - dy) > floor + radius + 16) return;
    return { x, y, dx, dy, speed };
  }

  function sweepRidge(brush: Brush, inset: number, pitch: number) {
    const start = Math.max(
      1,
      Math.floor((Math.min(brush.x, brush.x - brush.dx) - inset - 15) / pitch),
    );
    const end = Math.min(
      depth.length - 2,
      Math.ceil((Math.max(brush.x, brush.x - brush.dx) - inset + 15) / pitch),
    );
    for (let k = start; k <= end; k++) {
      const x = inset + k * pitch;
      const y = surfaceY(x) - thickness(k);
      const distance = brushDistance(brush, x, y);
      if (distance >= 14 || depth[k] < 0.45) continue;
      const swept = Math.min(depth[k] * 0.25, (1 - distance / 14) * brush.speed * 0.065);
      depth[k] -= swept;
      if (swept < 0.18 || powder.length >= 110) continue;
      powder.push({
        x,
        y,
        vx: (brush.dx / brush.speed) * rand(32, 102) + rand(-15, 15),
        vy: (brush.dy / brush.speed) * 16 - rand(17, 48),
        radius: rand(0.4, 1.35),
        age: 0,
        life: rand(0.38, 0.92),
      });
    }
  }

  function drawPowder(dt: number) {
    ctx.fillStyle = "#e9f3fc";
    for (let i = powder.length - 1; i >= 0; i--) {
      const grain = powder[i];
      grain.age += dt;
      if (grain.age >= grain.life) {
        powder.splice(i, 1);
        continue;
      }
      grain.vx *= Math.exp(-2.8 * dt);
      grain.vy += 78 * dt;
      grain.x += grain.vx * dt;
      grain.y += grain.vy * dt;
      ctx.globalAlpha = (1 - grain.age / grain.life) * 0.88;
      ctx.beginPath();
      ctx.arc(grain.x, grain.y, grain.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function flake(scatter: boolean) {
    const size = rand(0.55, 1.7);
    return {
      x: Math.random(),
      y: scatter ? rand(0, skyHeight) : 0,
      size,
      vy: 9 + size * 8,
      drift: 0,
      lift: 0,
      phase: rand(0, 6.28),
    };
  }
  const flakes: ReturnType<typeof flake>[] = [];
  let frame = 0,
    last = 0,
    clock = 0;
  function render(dt: number) {
    if (!width || !height) return;
    clock += dt;
    ctx.clearRect(-snowfieldGutter, 0, width + 2 * snowfieldGutter, skyHeight + fallDistance);
    const inset = radius * 0.24;
    const pitch = (width - 2 * inset) / (depth.length - 1);
    const brush = dt > 0 ? readBrush() : undefined;
    if (brush) sweepRidge(brush, inset, pitch);
    for (let i = 0; i < flakes.length; i++) {
      const f = flakes[i];
      f.y += dt * (f.vy + f.lift);
      f.x += (f.drift * dt) / width;
      const drag = Math.exp(-3 * dt);
      f.drift *= drag;
      f.lift *= drag;
      const x = f.x * width + Math.sin(clock * 0.72 + f.phase) * 5;
      if (brush) {
        const force = Math.max(0, 1 - brushDistance(brush, x, f.y) / 23);
        f.drift += (brush.dx / brush.speed) * 64 * force;
        f.lift -= 30 * force;
        f.drift = Math.max(-140, Math.min(140, f.drift));
        f.lift = Math.max(-65, f.lift);
      }
      const bin = Math.round((x - inset) / pitch);
      const overRim = bin >= 0 && bin < depth.length;
      const contact = overRim ? surfaceY(inset + bin * pitch) - thickness(bin) : floor + radius;
      if (f.y >= contact || x < -snowfieldGutter || x > width + snowfieldGutter) {
        if (overRim) {
          for (let j = -4; j <= 4; j++) {
            const k = bin + j;
            if (k < 0 || k >= depth.length) continue;
            const room = retention[k] - depth[k];
            const deposit = f.size * 0.82 * Math.exp((-j * j) / 6);
            depth[k] += Math.min(room, deposit * (room / retention[k]));
          }
        }
        flakes[i] = flake(false);
        continue;
      }
      ctx.globalAlpha = Math.max(0, Math.min(0.85, f.y / 35)) * (0.36 + f.size * 0.25);
      ctx.fillStyle = "#ecf6ff";
      ctx.beginPath();
      ctx.arc(x, f.y, f.size, 0, Math.PI * 2);
      ctx.fill();
    }
    // 只有靠近两端、重力沿斜面的分量足以破坏积雪黏聚力时，才在该侧触发滑动。
    if (dt > 0 && clock >= nextSlide) {
      for (let k = 1; k < depth.length - 1; k++) {
        const x = inset + k * pitch;
        const angle = shoulderAngle(Math.min(x, width - x));
        if (angle > 0.28 && thickness(k) * Math.sin(angle) > 1.42) {
          release(k, angle, pitch, inset);
          break;
        }
      }
    }
    ctx.globalAlpha = 1;
    const snow = ctx.createLinearGradient(0, floor - 8, 0, floor + radius / 2);
    snow.addColorStop(0, "#f3f8fc");
    snow.addColorStop(0.56, "#d7e4ef");
    snow.addColorStop(1, "#a4bbcd");
    ctx.fillStyle = snow;
    ctx.beginPath();
    ctx.moveTo(inset, surfaceY(inset));
    let lastY = surfaceY(inset);
    for (let k = 1; k < depth.length; k++) {
      const x = inset + k * pitch;
      const y = surfaceY(x) - thickness(k);
      ctx.quadraticCurveTo(x - pitch, lastY, x - pitch / 2, (lastY + y) / 2);
      lastY = y;
    }
    for (let k = depth.length - 1; k >= 0; k--) {
      const x = inset + k * pitch;
      ctx.lineTo(x, surfaceY(x));
    }
    ctx.closePath();
    ctx.fill();
    // 霜粒随局部雪层升降，同一位置的纹理不会逐帧闪动。
    ctx.fillStyle = "#ffffff";
    for (const grain of grains) {
      const snowHeight = thickness(grain.sample);
      if (snowHeight < 1.8) continue;
      const x = inset + grain.sample * pitch;
      ctx.globalAlpha = grain.opacity;
      ctx.beginPath();
      ctx.arc(x, surfaceY(x) - snowHeight * grain.level, grain.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    for (let i = slides.length - 1; i >= 0; i--) {
      const slide = slides[i];
      const steps = Math.ceil(dt * 120);
      for (let step = 0; step < steps; step++) advanceSlide(slide, dt / steps);
      const progress = Math.max(0, (slide.y - floor - radius) / (fallDistance - radius));
      if (progress >= 0.95) {
        slides.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.translate(slide.x, slide.y);
      ctx.rotate(slide.rotation);
      ctx.globalAlpha = 1 - progress;
      ctx.fillStyle = "#e0ebf2";
      ctx.fill(slide.shape);
      ctx.restore();
    }
    drawPowder(dt);
  }
  function tick(now: number) {
    frame = 0;
    if (document.hidden || reduced.matches) return;
    if (now - last >= 32) {
      render(last ? Math.min((now - last) / 1000, 0.08) : 0);
      last = now;
    }
    frame = requestAnimationFrame(tick);
  }
  function resume() {
    cancelAnimationFrame(frame);
    last = 0;
    recentPointer = undefined;
    previousPointer = undefined;
    if (reduced.matches) {
      render(0);
      return;
    }
    if (!document.hidden) frame = requestAnimationFrame(tick);
  }
  const resize = new ResizeObserver(() => {
    width = surface.offsetWidth;
    height = surface.offsetHeight;
    if (!width || !height) return;
    field.style.top = 3 - skyHeight + "px";
    field.style.height = skyHeight + fallDistance + "px";
    radius = Math.min(
      width / 3,
      height / 2,
      parseFloat(getComputedStyle(surface).borderTopLeftRadius) || 16,
    );
    field.style.left = -snowfieldGutter + "px";
    field.style.width = width + 2 * snowfieldGutter + "px";
    ctx = fit(field, width + 2 * snowfieldGutter, skyHeight + fallDistance);
    ctx.translate(snowfieldGutter, 0);
    paintIce(fit(rim, width, height), width, height, corners);
    const count = Math.max(12, Math.round(width / 18));
    while (flakes.length < count) flakes.push(flake(true));
    flakes.length = count;
    render(0);
  });
  resize.observe(surface);
  reduced.addEventListener("change", resume);
  document.addEventListener("visibilitychange", resume);
  document.addEventListener("pointermove", trackPointer, { passive: true });
  resume();
  return () => {
    cancelAnimationFrame(frame);
    resize.disconnect();
    reduced.removeEventListener("change", resume);
    document.removeEventListener("visibilitychange", resume);
    document.removeEventListener("pointermove", trackPointer);
    field.remove();
    rim.remove();
  };
}

window.addEventListener(
  "DOMContentLoaded",
  () => {
    const sheet = document.createElement("style");
    sheet.textContent = styles;
    document.head.append(sheet);
    let current: HTMLElement | null = null,
      clear: (() => void) | undefined;
    function attach() {
      const surface = document.querySelector<HTMLElement>("[data-chat-composer-main-surface]");
      if (surface === current) return;
      clear?.();
      current = surface;
      clear = surface ? freeze(surface) : undefined;
    }
    attach();
    window.setInterval(attach, 750);
  },
  { once: true },
);
