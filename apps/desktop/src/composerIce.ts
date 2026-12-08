type Point = { x: number; y: number };
type Vein = { path: Path2D; width: number; opacity: number };

const extent = { x: 174, y: 104 };
const rand = (min: number, max: number) => min + Math.random() * (max - min);
const distance = (point: Point) => Math.hypot(point.x / extent.x, point.y / extent.y);

// 把冰面分成大小不一的晶区，取相邻晶区之间的断裂边。
function crystalCell(site: Point, sites: Point[]) {
  let polygon = [{ x: 0, y: 0 }, { x: extent.x, y: 0 }, extent, { x: 0, y: extent.y }];
  for (const other of sites) {
    if (other === site || !polygon.length) continue;
    const dx = other.x - site.x;
    const dy = other.y - site.y;
    const offset = ((other.x + site.x) * dx + (other.y + site.y) * dy) / 2;
    const edgeDistance = (point: Point) => point.x * dx + point.y * dy - offset;
    const clipped: Point[] = [];
    for (let i = 0; i < polygon.length; i++) {
      const start = polygon[i];
      const end = polygon[(i + 1) % polygon.length];
      const a = edgeDistance(start);
      const b = edgeDistance(end);
      if (a <= 0) clipped.push(start);
      if (a <= 0 !== b <= 0) {
        const cross = a / (a - b);
        clipped.push({
          x: start.x + (end.x - start.x) * cross,
          y: start.y + (end.y - start.y) * cross,
        });
      }
    }
    polygon = clipped;
  }
  return polygon;
}

export function makeIceTexture(density: number) {
  const sites = Array.from({ length: Math.round(72 * density) }, () => ({
    x: Math.random() ** 2.1 * extent.x,
    y: Math.random() ** 1.9 * extent.y,
  }));
  const veins: Vein[] = [];
  for (const site of sites) {
    const cell = crystalCell(site, sites);
    for (let i = 0; i < cell.length; i++) {
      const a = cell[i];
      const b = cell[(i + 1) % cell.length];
      if (a.x > b.x) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy);
      if (
        length < 1.1 ||
        (dx === 0 && (a.x === 0 || a.x === extent.x)) ||
        (dy === 0 && (a.y === 0 || a.y === extent.y))
      )
        continue;
      const fade = Math.max(0, 1 - distance({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }));
      if (fade < rand(0.13, 0.55)) continue;
      const path = new Path2D();
      const split = rand(0.23, 0.69);
      const fracture = rand(-1.8, 1.8) * Math.min(1, length / 7);
      path.moveTo(a.x, a.y);
      path.lineTo(
        a.x + dx * split - (dy / length) * fracture,
        a.y + dy * split + (dx / length) * fracture,
      );
      path.lineTo(b.x, b.y);
      veins.push({ path, width: rand(0.4, 0.86), opacity: fade ** 1.6 * rand(0.16, 0.53) });
    }
  }

  // 晶区之间留出长裂隙和断开的毛细分叉，避免整个角落像均匀的网格。
  for (let i = 0; i < Math.round(16 * density); i++) {
    const path = new Path2D();
    let x = Math.random() ** 1.7 * 122;
    let y = rand(0, 6);
    let angle = rand(0.32, 2.28);
    path.moveTo(x, y);
    const segments = Math.round(rand(3, 7));
    for (let j = 0; j < segments; j++) {
      const step = rand(2.2, 9);
      angle += rand(-0.7, 0.7);
      x += Math.cos(angle) * step;
      y += Math.sin(angle) * step;
      path.lineTo(x, y);
      if (j > 0 && Math.random() < 0.4) {
        const branch = angle + (Math.random() < 0.5 ? -1 : 1) * rand(0.44, 1.4);
        const reach = rand(1.9, 6.7);
        path.lineTo(x + Math.cos(branch) * reach, y + Math.sin(branch) * reach);
        path.moveTo(x, y);
      }
    }
    veins.push({
      path,
      width: rand(0.35, 0.7),
      opacity: rand(0.15, 0.37) * Math.max(0.16, 1 - distance({ x, y })),
    });
  }

  const frost: (Point & { size: number; opacity: number })[] = [];
  for (let i = 0; i < 770 * density; i++) {
    const x = Math.random() ** 1.35 * extent.x;
    const y = Math.random() ** 1.28 * extent.y;
    const fade = Math.max(0, 1 - distance({ x, y }));
    if (fade < rand(0, 0.74)) continue;
    frost.push({ x, y, size: rand(0.22, 0.88), opacity: rand(0.11, 0.44) * fade ** 1.4 });
  }
  return { veins, frost };
}

export function paintIce(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  textures: ReturnType<typeof makeIceTexture>[],
) {
  for (const [index, { veins, frost }] of textures.entries()) {
    const span = Math.min(width * 0.29, index === 1 ? 182 : 92);
    const rise = Math.min(height, index === 1 ? 100 : 52);
    ctx.save();
    ctx.translate(index === 1 ? width : 0, index === 1 ? 0 : height);
    ctx.scale(
      ((index === 1 ? -1 : 1) * span) / extent.x,
      ((index === 1 ? 1 : -1) * rise) / extent.y,
    );
    const mist = ctx.createRadialGradient(0, 0, 3, 0, 0, 108);
    mist.addColorStop(0, "rgba(203,226,241,.11)");
    mist.addColorStop(0.44, "rgba(193,220,239,.04)");
    mist.addColorStop(1, "rgba(193,220,239,0)");
    ctx.fillStyle = mist;
    ctx.fillRect(0, 0, extent.x, extent.y);
    ctx.lineJoin = "round";
    for (const { path, width: lineWidth, opacity } of veins) {
      ctx.lineWidth = lineWidth;
      ctx.strokeStyle = `rgba(216,236,250,${opacity})`;
      ctx.stroke(path);
    }
    for (const { x, y, size, opacity } of frost) {
      ctx.fillStyle = `rgba(228,242,252,${opacity})`;
      ctx.beginPath();
      ctx.arc(x, y, size, 0, 2 * Math.PI);
      ctx.fill();
    }
    ctx.restore();
  }
}
