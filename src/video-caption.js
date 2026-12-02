const CENTER_X = 360;
const CENTER_Y = 684;
const LINE_HEIGHT = 68;
const clamp = value => Math.max(0, Math.min(1, value));
const ease = value => 1 - (1 - clamp(value)) ** 3;
const smooth = value => {
  const position = clamp(value);
  return position * position * (3 - 2 * position);
};

function lineY(lines, index) {
  return CENTER_Y + (index - (lines.length - 1) / 2) * LINE_HEIGHT;
}

function drawLines(ctx, lines, { x = 0, y = 0, scale = 1, opacity = 1, blur = 0 } = {}) {
  ctx.save();
  ctx.translate(CENTER_X + x, CENTER_Y + y);
  ctx.scale(scale, scale);
  ctx.globalAlpha = opacity;
  if (blur) ctx.filter = `blur(${blur}px)`;
  lines.forEach((line, index) => ctx.fillText(line, 0, lineY(lines, index) - CENTER_Y));
  ctx.restore();
}

function drawMovingLines(ctx, lines, progress, split) {
  const last = Math.max(1, lines.length - 1);
  const delay = split ? Math.min(0.08, 0.14 / last) : Math.min(0.15, 0.28 / last);
  ctx.save();
  lines.forEach((line, index) => {
    const position = split ? (progress - index * delay) / 0.86 : (progress - 0.18 - index * delay) / 0.54;
    const remaining = 1 - ease(position);
    ctx.globalAlpha = smooth(split ? progress * 1.3 : position);
    const x = split ? (index % 2 === 0 ? -190 : 190) * remaining : 0;
    const y = split ? 0 : 40 * remaining;
    ctx.fillText(line, CENTER_X + x, lineY(lines, index) + y);
  });
  ctx.restore();
}

function segmentLines(ctx, lines, segmenter) {
  let count = 0;
  const rows = lines.map((line, index) => ({
    line,
    y: lineY(lines, index),
    width: ctx.measureText(line).width,
    parts: [...segmenter.segment(line)].filter(part => part.segment.trim()).map(part => ({
      end: part.index + part.segment.length,
      order: count++,
    })),
  }));
  return { rows, count };
}

function drawWords(ctx, { rows, count }, progress) {
  const direction = ctx.direction === "rtl" ? -1 : 1;
  ctx.save();
  ctx.textAlign = "start";
  for (const { line, y, width, parts } of rows) {
    const start = CENTER_X - direction * width / 2;
    let end = 0;
    let offset = 0;
    for (const part of parts) {
      const position = clamp((progress - 0.12 - 0.58 * part.order / Math.max(1, count - 1)) / 0.22);
      if (position === 0) break;
      const nextOffset = ctx.measureText(line.slice(0, part.end)).width;
      if (position === 1) {
        end = part.end;
        offset = nextOffset;
        continue;
      }
      // Draw the whole line in a clip to preserve shaping and bidi layout.
      ctx.save();
      ctx.beginPath();
      ctx.rect(start + direction * offset, y - LINE_HEIGHT, direction * (nextOffset - offset), LINE_HEIGHT * 2);
      ctx.clip();
      ctx.globalAlpha = smooth(position);
      ctx.fillText(line, start, y + 13 * (1 - ease(position)));
      ctx.restore();
      offset = nextOffset;
    }
    if (end) ctx.fillText(line.slice(0, end), start, y);
  }
  ctx.restore();
}

function drawTypedText(ctx, { rows, count }, progress) {
  const limit = Math.floor(clamp((progress - 0.08) / 0.83) * count);
  const direction = ctx.direction === "rtl" ? -1 : 1;
  let cursor;
  ctx.save();
  ctx.textAlign = "start";
  for (const { line, y, width, parts } of rows) {
    const start = CENTER_X - direction * width / 2;
    cursor ??= { x: start, y };
    const last = parts.findLast(part => part.order < limit);
    if (!last) break;
    const text = line.slice(0, last.end);
    ctx.fillText(text, start, y);
    cursor = { x: start + direction * (ctx.measureText(text).width + 4), y };
  }
  if (cursor) {
    ctx.globalAlpha = 0.82 * smooth(progress * 12) * (1 - smooth((progress - 0.90) * 10));
    ctx.fillStyle = "#ffcb91";
    ctx.fillRect(cursor.x, cursor.y - 20, 2, 44);
  }
  ctx.restore();
}

const effects = {
  push: {
    duration: 0.74,
    draw(ctx, old, next, progress) {
      const position = smooth(progress);
      old({ x: -690 * position, opacity: 1 - 0.84 * position });
      drawLines(ctx, next, { x: 690 * (1 - position), opacity: 0.45 + 0.55 * position });
    },
  },
  focus: {
    duration: 0.90,
    draw(ctx, old, next, progress) {
      old({ blur: progress * 13, opacity: 1 - smooth(progress * 1.9) });
      drawLines(ctx, next, { blur: 16 * (1 - progress) ** 2, opacity: smooth((progress + 0.08) / 0.83) });
    },
  },
  zoom: {
    duration: 0.82,
    draw(ctx, old, next, progress) {
      old({ scale: 1 + 0.10 * progress, opacity: 1 - smooth(progress * 1.9) });
      drawLines(ctx, next, { scale: 0.73 + 0.27 * ease(progress), opacity: smooth(progress * 1.25) });
    },
  },
  lines: {
    duration: 0.96,
    draw(ctx, old, next, progress) {
      old({ y: -15 * progress, opacity: 1 - smooth(progress * 2.8) });
      drawMovingLines(ctx, next, progress, false);
    },
  },
  words: {
    duration: 1.32,
    granularity: "word",
    draw(ctx, old, _next, progress, segments) {
      old({ opacity: 1 - smooth(progress * 5) });
      drawWords(ctx, segments, progress);
    },
  },
  typewriter: {
    duration: 1.43,
    granularity: "grapheme",
    draw(ctx, old, _next, progress, segments) {
      old({ opacity: 1 - smooth(progress * 7) });
      drawTypedText(ctx, segments, progress);
    },
  },
  split: {
    duration: 0.85,
    draw(ctx, old, next, progress) {
      old({ opacity: 1 - smooth(progress * 2.7) });
      drawMovingLines(ctx, next, progress, true);
    },
  },
};

export const captionTransitions = Object.freeze(Object.keys(effects));
export const normalizeCaptionTransition = value => typeof value === "string" && Object.hasOwn(effects, value) ? value : "none";

export function createCaptionRenderer(transition, locale, textDirection) {
  const effect = effects[normalizeCaptionTransition(transition)];
  const segmenter = effect?.granularity && new Intl.Segmenter(locale, { granularity: effect.granularity });
  let lastLines, segments;
  return (ctx, lines, previous, age, dwell) => {
    ctx.direction = textDirection(lines[0] || "");
    const duration = Math.min(effect?.duration ?? 0, dwell * 0.7);
    if (!previous?.length || age >= duration) {
      lines.forEach((line, index) => ctx.fillText(line, CENTER_X, lineY(lines, index)));
      return;
    }
    if (segmenter && lastLines !== lines) {
      segments = segmentLines(ctx, lines, segmenter);
      lastLines = lines;
    }
    const old = options => {
      ctx.save();
      ctx.direction = textDirection(previous[0]);
      drawLines(ctx, previous, options);
      ctx.restore();
    };
    effect.draw(ctx, old, lines, clamp(age / duration), segments);
  };
}
