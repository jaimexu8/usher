/**
 * @typedef {{ userId: string, username: string }} SoundOwner
 * @typedef {{ path: string, name: string, folder: "uploaded" | "recorded", sizeBytes: number,
 *   durationMs?: number, modifiedAtMs: number, favorite: boolean,
 *   addedBy: SoundOwner | null }} Sound
 * @typedef {{ id: number, userId: string, username: string, avatarUrl: string | null,
 *   startedAtMs: number, durationMs: number, transcript: string | null,
 *   transcriptStatus: "done" | "failed", soundFile: string | null,
 *   peaks: number[] | null, favorite: boolean }} Clip
 * @typedef {{ userId: string, username: string, avatarUrl?: string, clipCount: number }} VoiceUser
 * @typedef {"off" | "light" | "strong"} NoiseLevel
 * @typedef {{ startMs: number, endMs: number, noise: NoiseLevel, clarity: boolean }} EditSpec
 * @typedef {"play" | "add" | "remove" | "skip"} MemberAction
 * @typedef {{ free: boolean, cost: number, paidToday: number,
 *   freeEveryMs: number | null, nextFreeAtMs: number | null }} PlayAllowance
 * @typedef {{ free: boolean, cost: number, paidToday: number,
 *   freePerDay: number, freeLeftToday: number }} QuotaAllowance
 * @typedef {{ level: number, topLevel: number, xp: number, gold: number, xpToNextGold: number,
 *   play: PlayAllowance, add: QuotaAllowance, remove: QuotaAllowance, skip: QuotaAllowance,
 *   sounds: { owned: number, cap: number } }} MemberStatus
 * @typedef {{ user: { id: string, username: string, avatarUrl: string | null }, owner: boolean,
 *   status: MemberStatus | null }} Me
 */

const ICONS = {
  play: "M8 5.5v13l10.5-6.5z",
  pause: "M7 5h3.5v14H7zm6.5 0H17v14h-3.5z",
  trash: "M9 4h6l1 2h4v2H4V6h4zm-3 6h12l-1 10H7z",
  add: "M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z",
  check: "M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6L20.1 8.4 18.7 7z",
  edit: "M4 17.25V20h2.75L16.8 9.95l-2.75-2.75zM19.7 7.04a1 1 0 0 0 0-1.41l-1.33-1.33a1 1 0 0 0-1.41 0l-1.2 1.2 2.75 2.75z",
  stop: "M7 7h10v10H7z",
  skip: "M6 18l8.5-6L6 6zm10-12v12h2V6z",
  previous: "M6 6h2v12H6zm3.5 6 8.5 6V6z",
  shuffle:
    "M10.59 9.17 5.41 4 4 5.41l5.17 5.17zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04z",
  repeat: "M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z",
  repeatOne: "M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2zm-4-2V9h-1l-2 1v1h1.5v4z",
  up: "M7 14l5-5 5 5z",
  down: "M7 10l5 5 5-5z",
  star: "M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z",
  starOutline:
    "M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28z",
  voice:
    "M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05A4.5 4.5 0 0 0 16.5 12M14 3.23v2.06a7 7 0 0 1 0 13.42v2.06a9 9 0 0 0 0-17.54",
};

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
function byId(id) {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`missing #${id}`);
  return element;
}

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, string>} [attrs]
 * @param {(Node | string)[]} children
 * @returns {HTMLElementTagNameMap[K]}
 */
function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  element.append(...children);
  return element;
}

/** @param {keyof typeof ICONS} name */
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

/**
 * @param {keyof typeof ICONS} name
 * @param {string} label
 * @param {string} [className]
 */
function iconButton(name, label, className = "icon") {
  const button = h("button", {
    type: "button",
    class: className,
    "aria-label": label,
    title: label,
  });
  button.append(icon(name));
  return button;
}

/**
 * @param {boolean} favorite
 * @param {string} name
 * @param {(favorite: boolean) => Promise<void>} save
 */
function starButton(favorite, name, save) {
  const button = h("button", { type: "button", class: "icon star" });
  const show = (/** @type {boolean} */ on) => {
    button.replaceChildren(icon(on ? "star" : "starOutline"));
    button.setAttribute("aria-pressed", String(on));
    const label = on ? `Remove ${name} from favorites` : `Add ${name} to favorites`;
    button.setAttribute("aria-label", label);
    button.title = label;
  };
  show(favorite);
  button.addEventListener("click", () => {
    const next = button.getAttribute("aria-pressed") !== "true";
    show(next);
    button.disabled = true;
    save(next)
      .catch((/** @type {unknown} */ error) => {
        show(!next);
        toast(errorMessage(error));
      })
      .finally(() => {
        button.disabled = false;
      });
  });
  return button;
}

/** @param {number} seconds */
function clock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** @param {number | undefined} ms */
function formatDuration(ms) {
  if (ms === undefined) return "?";
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return clock(ms / 1000);
}

/** @param {number} bytes */
function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** @param {number} count @param {string} noun */
function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

let toastTimer = 0;
/** @param {string} message */
function toast(message) {
  const element = byId("toast");
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    element.hidden = true;
  }, 3500);
}

class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<unknown>}
 */
async function api(url, init) {
  const response = await fetch(url, init);
  if (response.status === 401) {
    location.href = "/login";
    throw new Error("signed out");
  }
  /** @type {unknown} */
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `request failed (${response.status})`;
    throw new ApiError(message, response.status);
  }
  return body;
}

/**
 * @param {string} url
 * @param {unknown} body
 */
function postJson(url, body) {
  return api(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/* ---------- Player with waveform ---------- */

/**
 * @typedef {{ src: string, durationMs: number, peaks: number[] | null, canvas: HTMLCanvasElement,
 *   time: HTMLSpanElement, button: HTMLButtonElement, root: HTMLElement,
 *   loadPeaks: (() => Promise<number[]>) | undefined }} Track
 */

const audio = new Audio();
audio.preload = "metadata";
/** @type {Map<string, Set<Track>>} */
const tracks = new Map();
/** @type {string | undefined} */
let currentSrc;
let frame = 0;

const colors = (() => {
  const style = getComputedStyle(document.documentElement);
  const read = (/** @type {string} */ name, /** @type {string} */ fallback) =>
    style.getPropertyValue(name).trim() || fallback;
  return {
    played: read("--accent", "#6fb38a"),
    rest: read("--wave", "#4a4d55"),
    head: read("--text", "#e7e7ea"),
    selection: read("--selection", "rgba(111, 179, 138, 0.14)"),
  };
})();

/** @param {string} src */
function liveTracks(src) {
  const set = tracks.get(src);
  if (set === undefined) return [];
  for (const track of set) {
    if (!track.root.isConnected) set.delete(track);
  }
  if (set.size === 0) tracks.delete(src);
  return [...set];
}

/** @param {Track} track */
function durationSeconds(track) {
  if (track.src === currentSrc && Number.isFinite(audio.duration) && audio.duration > 0) {
    return audio.duration;
  }
  return track.durationMs / 1000;
}

/** @param {Track} track */
function progressOf(track) {
  if (track.src !== currentSrc) return 0;
  const duration = durationSeconds(track);
  return duration > 0 ? Math.min(1, audio.currentTime / duration) : 0;
}

/**
 * @param {readonly number[]} peaks
 * @param {number} index
 * @param {number} count
 */
function barLevel(peaks, index, count) {
  const start = Math.floor((index * peaks.length) / count);
  const end = Math.max(start + 1, Math.floor(((index + 1) * peaks.length) / count));
  let max = 0;
  for (let i = start; i < end; i++) max = Math.max(max, peaks[i] ?? 0);
  return max / 100;
}

/** @param {Track} track */
function drawTrack(track) {
  const { canvas } = track;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width === 0 || height === 0) return;
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext("2d");
  if (context === null) return;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);

  const active = track.src === currentSrc;
  const progress = progressOf(track);
  const bar = 2;
  const step = 4;
  const count = Math.max(1, Math.floor((width + step - bar) / step));
  for (let i = 0; i < count; i++) {
    const level = track.peaks === null ? 0 : barLevel(track.peaks, i, count);
    const barHeight = Math.max(2, level * height);
    const x = i * step;
    context.fillStyle = active && (x + bar / 2) / width <= progress ? colors.played : colors.rest;
    context.fillRect(x, (height - barHeight) / 2, bar, barHeight);
  }
  if (active) {
    context.fillStyle = colors.head;
    context.fillRect(Math.min(width - 1, Math.round(progress * width)), 0, 1, height);
  }

  const total = durationSeconds(track);
  track.time.textContent = active
    ? `${clock(audio.currentTime)} / ${clock(total)}`
    : formatDuration(track.durationMs);
  track.canvas.setAttribute("aria-valuemax", String(Math.round(total)));
  track.canvas.setAttribute("aria-valuenow", String(Math.round(active ? audio.currentTime : 0)));
}

/** @param {string | undefined} src */
function drawSrc(src) {
  if (src === undefined) return;
  for (const track of liveTracks(src)) {
    const playing = src === currentSrc && !audio.paused;
    if (track.button.classList.contains("playing") !== playing) {
      track.button.replaceChildren(icon(playing ? "pause" : "play"));
      track.button.setAttribute("aria-label", playing ? "Pause" : "Play");
      track.button.classList.toggle("playing", playing);
    }
    track.root.classList.toggle("active", src === currentSrc);
    drawTrack(track);
  }
}

function tick() {
  drawSrc(currentSrc);
  frame = audio.paused ? 0 : requestAnimationFrame(tick);
}

audio.addEventListener("play", () => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(tick);
});
audio.addEventListener("pause", () => {
  drawSrc(currentSrc);
});
audio.addEventListener("seeked", () => {
  drawSrc(currentSrc);
});
audio.addEventListener("loadedmetadata", () => {
  drawSrc(currentSrc);
});
audio.addEventListener("ended", () => {
  const ended = currentSrc;
  currentSrc = undefined;
  drawSrc(ended);
});

/**
 * @param {string} src
 * @param {number} [fraction]
 */
function play(src, fraction) {
  if (currentSrc !== src) {
    const previous = currentSrc;
    currentSrc = src;
    audio.src = src;
    drawSrc(previous);
  }
  if (fraction !== undefined) seekTo(fraction);
  audio.play().catch((/** @type {unknown} */ error) => {
    if (error instanceof DOMException && error.name === "AbortError") return;
    toast(`Could not play: ${errorMessage(error)}`);
  });
  drawSrc(src);
}

/** @param {number} fraction */
function seekTo(fraction) {
  const apply = () => {
    const track = currentSrc === undefined ? undefined : liveTracks(currentSrc)[0];
    const duration = track === undefined ? audio.duration : durationSeconds(track);
    if (Number.isFinite(duration) && duration > 0) {
      audio.currentTime = Math.min(duration, Math.max(0, fraction * duration));
    }
    drawSrc(currentSrc);
  };
  if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) apply();
  else audio.addEventListener("loadedmetadata", apply, { once: true });
}

/** @param {string} src */
function stopIfPlaying(src) {
  if (currentSrc !== src) return;
  audio.pause();
  currentSrc = undefined;
}

/** @type {WeakMap<Element, Track>} */
const trackOf = new WeakMap();
const peakObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    peakObserver.unobserve(entry.target);
    const track = trackOf.get(entry.target);
    if (track?.loadPeaks === undefined || track.peaks !== null) continue;
    track.loadPeaks().then(
      (peaks) => {
        track.peaks = peaks;
        drawTrack(track);
      },
      () => {
        track.peaks = [];
        drawTrack(track);
      },
    );
  }
});
const resizeObserver = new ResizeObserver((entries) => {
  for (const entry of entries) {
    const track = trackOf.get(entry.target);
    if (track !== undefined) drawTrack(track);
  }
});

/**
 * @param {HTMLElement} root
 * @param {{ src: string, durationMs: number, peaks: number[] | null, peaksUrl: string }} options
 */
function trackControls(root, options) {
  const button = iconButton("play", "Play", "icon play");
  const canvas = h("canvas", {
    class: "wave-canvas",
    role: "slider",
    tabindex: "0",
    "aria-label": "Playback position",
    "aria-valuemin": "0",
  });
  const time = h("span", { class: "wave-time" });
  /** @type {Track} */
  const track = {
    src: options.src,
    durationMs: options.durationMs,
    peaks: options.peaks,
    canvas,
    time,
    button,
    root,
    loadPeaks:
      options.peaks === null
        ? async () => {
            const body = /** @type {{ peaks: number[] }} */ (await api(options.peaksUrl));
            return body.peaks;
          }
        : undefined,
  };
  const set = tracks.get(track.src) ?? new Set();
  set.add(track);
  tracks.set(track.src, set);
  trackOf.set(canvas, track);
  peakObserver.observe(canvas);
  resizeObserver.observe(canvas);

  button.addEventListener("click", () => {
    if (track.src === currentSrc && !audio.paused) audio.pause();
    else play(track.src);
  });

  /** @param {PointerEvent} event */
  const fractionAt = (event) => {
    const rect = canvas.getBoundingClientRect();
    return rect.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0;
  };
  canvas.addEventListener("pointerdown", (event) => {
    canvas.setPointerCapture(event.pointerId);
    if (track.src === currentSrc) seekTo(fractionAt(event));
    else play(track.src, fractionAt(event));
  });
  canvas.addEventListener("pointermove", (event) => {
    if (canvas.hasPointerCapture(event.pointerId) && track.src === currentSrc) {
      seekTo(fractionAt(event));
    }
  });
  canvas.addEventListener("keydown", (event) => {
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      button.click();
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    if (track.src !== currentSrc) return;
    const duration = durationSeconds(track);
    if (duration <= 0) return;
    const delta = event.key === "ArrowLeft" ? -2 : 2;
    seekTo((audio.currentTime + delta) / duration);
  });

  if (track.src === currentSrc) {
    queueMicrotask(() => {
      drawSrc(track.src);
    });
  }
  return { button, wave: h("div", { class: "wave" }, canvas, time) };
}

/* ---------- Selection ---------- */

/**
 * @typedef {{ keys: () => string[], clear: () => void, selectAll: () => void,
 *   refresh: () => void, size: () => number, remove: () => void }} Selection
 */

/**
 * @param {{ container: HTMLElement, bar: HTMLElement, noun: string,
 *   onDelete: (keys: string[]) => Promise<void> }} options
 * @returns {Selection}
 */
function createSelection(options) {
  const { container, bar, noun } = options;
  /** @type {Set<string>} */
  const selected = new Set();
  /** @type {string | undefined} */
  let anchor;
  const count = /** @type {HTMLElement} */ (bar.querySelector(".selection-count"));

  const items = () => [...container.querySelectorAll("[data-key]")];
  /** @param {Element} item */
  const keyOf = (item) => item.getAttribute("data-key") ?? "";

  const refresh = () => {
    const present = new Set(items().map(keyOf));
    for (const key of selected) {
      if (!present.has(key)) selected.delete(key);
    }
    for (const item of items()) {
      const on = selected.has(keyOf(item));
      item.classList.toggle("selected", on);
      item.querySelector(".select-box")?.setAttribute("aria-checked", String(on));
    }
    container.classList.toggle("selecting", selected.size > 0);
    bar.hidden = selected.size === 0;
    count.textContent = `${selected.size} selected`;
  };

  container.addEventListener("mousedown", (event) => {
    const target = /** @type {Element} */ (event.target);
    if (isOwner && event.shiftKey && target.closest("[data-key]") !== null) event.preventDefault();
  });

  container.addEventListener("click", (event) => {
    if (!isOwner) return;
    const target = /** @type {Element} */ (event.target);
    const item = target.closest("[data-key]");
    if (item === null) return;
    const viaBox = target.closest(".select-box") !== null;
    if (!viaBox && target.closest("button, a, input, canvas, .wave") !== null) return;
    if (!viaBox && (window.getSelection()?.toString() ?? "") !== "" && !event.shiftKey) return;
    const key = keyOf(item);
    if (event.shiftKey && anchor !== undefined) {
      const keys = items().map(keyOf);
      const from = keys.indexOf(anchor);
      const to = keys.indexOf(key);
      if (from !== -1 && to !== -1) {
        if (!event.ctrlKey && !event.metaKey) selected.clear();
        for (const rangeKey of keys.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          selected.add(rangeKey);
        }
      }
    } else if (event.ctrlKey || event.metaKey || viaBox) {
      if (selected.has(key)) selected.delete(key);
      else selected.add(key);
      anchor = key;
    } else {
      const only = selected.size === 1 && selected.has(key);
      selected.clear();
      if (!only) selected.add(key);
      anchor = key;
    }
    refresh();
  });

  const clear = () => {
    selected.clear();
    anchor = undefined;
    refresh();
  };
  const selectAll = () => {
    for (const item of items()) selected.add(keyOf(item));
    refresh();
  };
  const remove = () => {
    const keys = [...selected];
    if (keys.length === 0) return;
    if (!confirm(`Delete ${plural(keys.length, noun)}? This can't be undone.`)) return;
    options.onDelete(keys).then(
      () => {
        selected.clear();
        anchor = undefined;
        refresh();
      },
      (/** @type {unknown} */ error) => {
        toast(errorMessage(error));
      },
    );
  };

  bar.addEventListener("click", (event) => {
    const action = /** @type {Element} */ (event.target).closest("[data-action]");
    switch (action?.getAttribute("data-action")) {
      case "all":
        selectAll();
        break;
      case "delete":
        remove();
        break;
      case "clear":
        clear();
        break;
    }
  });

  return {
    keys: () => [...selected],
    clear,
    selectAll,
    refresh,
    size: () => selected.size,
    remove,
  };
}

/** @param {string} label */
function selectBox(label) {
  return h("button", {
    type: "button",
    class: "select-box",
    role: "checkbox",
    "aria-checked": "false",
    "aria-label": label,
  });
}

/* ---------- Tabs ---------- */

/** @typedef {"sounds" | "music" | "recordings"} TabName */

/** @type {TabName} */
let activeTab = "sounds";

/**
 * @param {string | null} value
 * @returns {TabName}
 */
function tabName(value) {
  return value === "music" || value === "recordings" ? value : "sounds";
}

/** @param {TabName} name */
function showTab(name) {
  activeTab = name;
  for (const tab of document.querySelectorAll("[data-tab]")) {
    tab.setAttribute("aria-selected", String(tab.getAttribute("data-tab") === name));
  }
  byId("tab-sounds").hidden = name !== "sounds";
  byId("tab-music").hidden = name !== "music";
  byId("tab-recordings").hidden = name !== "recordings";
  try {
    localStorage.setItem("usher-tab", name);
  } catch {
    /* storage unavailable */
  }
  if (name === "sounds") void loadSounds();
  else if (name === "music") void watchMusic();
  else void loadRecordings(true);
}

for (const tab of document.querySelectorAll("[data-tab]")) {
  tab.addEventListener("click", () => {
    showTab(tabName(tab.getAttribute("data-tab")));
  });
}

byId("logout").addEventListener("click", () => {
  void api("/api/logout", { method: "POST" }).finally(() => {
    location.href = "/login";
  });
});

/* ---------- Account and allowance ---------- */

let isOwner = false;
/** @type {string | undefined} */
let myId;
/** @type {MemberStatus | null} */
let memberStatus = null;

/** @param {number} ms */
function formatWait(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * @param {string} value
 * @param {string[]} meta
 */
function allowanceParts(value, meta) {
  return [
    h("span", {}, value),
    ...(meta.length === 0 ? [] : [h("span", { class: "allow-meta" }, meta.join(" · "))]),
  ];
}

/** @param {PlayAllowance} play */
function playAllowance(play) {
  if (play.freeEveryMs === null) {
    return allowanceParts(`${play.cost} gold`, ["No free plays at your level"]);
  }
  const every = `1 free every ${formatWait(play.freeEveryMs)}`;
  if (play.free) return allowanceParts("Free now", [every]);
  const wait = formatWait((play.nextFreeAtMs ?? Date.now()) - Date.now());
  return allowanceParts(`${play.cost} gold now`, [`free again in ${wait}`, every]);
}

/**
 * @param {QuotaAllowance} quota
 * @param {string[]} extra
 */
function quotaAllowance(quota, extra) {
  if (quota.freePerDay === 0) {
    return allowanceParts(`${quota.cost} gold`, ["No free ones at your level", ...extra]);
  }
  if (quota.free) {
    return allowanceParts(`${quota.freeLeftToday} of ${quota.freePerDay} free left today`, extra);
  }
  return allowanceParts(`${quota.cost} gold`, [
    `all ${quota.freePerDay} free used today`,
    ...extra,
  ]);
}

function renderWallet() {
  const status = memberStatus;
  byId("wallet").hidden = status === null;
  if (status === null) return;
  byId("wallet-gold").textContent = `${Math.max(0, status.gold)} gold`;
  byId("wallet-level").textContent = `Level ${status.level}`;
  byId("wallet-next").textContent = `${status.xpToNextGold} XP to the next gold`;
  byId("allow-play").replaceChildren(...playAllowance(status.play));
  byId("allow-add").replaceChildren(...quotaAllowance(status.add, []));
  byId("allow-remove").replaceChildren(
    ...quotaAllowance(status.remove, ["your own are always free"]),
  );
  byId("allow-skip").replaceChildren(
    ...quotaAllowance(status.skip, ["your own songs are always free"]),
  );
  const { owned, cap } = status.sounds;
  byId("allow-sounds").replaceChildren(
    ...allowanceParts(`${owned} of ${cap}`, [
      owned >= cap ? "delete one to add another" : `room for ${cap - owned} more`,
    ]),
  );
  byId("sound-room").textContent =
    owned >= cap
      ? `You have ${owned} of ${cap} sounds. Delete one of yours to add another.`
      : `You can add ${plural(cap - owned, "more sound")} at your level.`;
}

async function loadMe() {
  const me = /** @type {Me} */ (await api("/api/me"));
  isOwner = me.owner;
  myId = me.user.id;
  memberStatus = me.status;
  document.body.classList.toggle("owner", me.owner);
  byId("me").replaceChildren(
    avatar(me.user.avatarUrl, me.user.username),
    h("span", { class: "me-name" }, me.user.username),
  );
  renderWallet();
}

function refreshMe() {
  if (isOwner) return;
  loadMe().catch((/** @type {unknown} */ error) => {
    toast(`Could not refresh your gold: ${errorMessage(error)}`);
  });
}

window.setInterval(() => {
  const play = memberStatus?.play;
  if (play === undefined || play.free || play.nextFreeAtMs === null) return;
  if (Date.now() >= play.nextFreeAtMs) refreshMe();
  else renderWallet();
}, 15_000);

/**
 * Checks a member can pay for an action and asks before spending gold.
 * @param {MemberAction} action
 * @param {string} what
 */
function confirmSpend(action, what) {
  const status = memberStatus;
  if (isOwner || status === null || status[action].free) return true;
  const { cost } = status[action];
  if (cost > status.gold) {
    toast(`That costs ${cost} gold and you have ${Math.max(0, status.gold)}`);
    return false;
  }
  return confirm(`${what} for ${cost} gold? You have ${status.gold}.`);
}

/** @param {unknown} body */
function paidNote(body) {
  const cost =
    typeof body === "object" && body !== null && "cost" in body && typeof body.cost === "number"
      ? body.cost
      : 0;
  return cost > 0 ? ` for ${cost} gold` : "";
}

/* ---------- Sounds ---------- */

const soundSelection = createSelection({
  container: byId("sound-lists"),
  bar: byId("sounds-selection"),
  noun: "sound",
  onDelete: async (paths) => {
    for (const path of paths) stopIfPlaying(soundSrc(path));
    const { deleted } = /** @type {{ deleted: number }} */ (
      await postJson("/api/sounds/delete", { paths })
    );
    toast(`Deleted ${plural(deleted, "sound")}`);
    await loadSounds();
  },
});

/** @param {string} path */
function soundSrc(path) {
  return `/api/sounds/audio?path=${encodeURIComponent(path)}`;
}

/** @param {Sound} sound */
function soundRow(sound) {
  const voice = iconButton("voice", `Play ${sound.name} in voice`, "icon voice-only");
  const row = h("li", { class: "row", "data-key": sound.path });
  const { button, wave } = trackControls(row, {
    src: soundSrc(sound.path),
    durationMs: sound.durationMs ?? 0,
    peaks: null,
    peaksUrl: `/api/sounds/peaks?path=${encodeURIComponent(sound.path)}`,
  });
  const mine = isOwner || (sound.addedBy !== null && sound.addedBy.userId === myId);
  const main = h(
    "div",
    { class: "row-main" },
    h(
      "div",
      { class: "row-top" },
      h("span", { class: "row-name", title: sound.name }, sound.name),
      h("span", { class: "meta" }, formatSize(sound.sizeBytes)),
      ...(sound.addedBy === null || sound.addedBy.userId === myId
        ? []
        : [h("span", { class: "meta" }, `by ${sound.addedBy.username}`)]),
    ),
    wave,
  );
  voice.addEventListener("click", () => {
    if (!confirmSpend("play", `Play "${sound.name}" in voice`)) return;
    voice.disabled = true;
    postJson("/api/soundboard/play", { path: sound.path })
      .then(
        (body) => {
          toast(`Playing ${sound.name} in voice${paidNote(body)}`);
        },
        (/** @type {unknown} */ error) => {
          toast(errorMessage(error));
        },
      )
      .finally(() => {
        voice.disabled = false;
        refreshMe();
      });
  });
  if (!mine) {
    row.append(button, main, voice);
    return row;
  }

  const edit = iconButton("edit", `Edit ${sound.name}`);
  const remove = iconButton("trash", `Delete ${sound.name}`, "icon danger");
  if (isOwner) {
    const star = starButton(sound.favorite, sound.name, async (favorite) => {
      await api("/api/sounds/favorite", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: sound.path, favorite }),
      });
      await loadSounds();
    });
    row.append(selectBox(`Select ${sound.name}`), button, main, star, voice, edit, remove);
  } else {
    row.append(button, main, voice, edit, remove);
  }
  edit.addEventListener("click", () => {
    openEditor({
      title: "Edit sound",
      subtitle: sound.folder === "recorded" ? "From recordings" : "Uploaded",
      src: soundSrc(sound.path),
      durationMs: sound.durationMs ?? 0,
      peaksUrl: `/api/sounds/peaks?path=${encodeURIComponent(sound.path)}`,
      previewUrl: `/api/sounds/preview?path=${encodeURIComponent(sound.path)}`,
      name: sound.name.replace(/\.[^.]+$/, ""),
      save: async (spec, name) => {
        let path = sound.path;
        if (name !== undefined) {
          path = /** @type {{ path: string }} */ (
            await postJson("/api/sounds/rename", { path, name })
          ).path;
        }
        if (spec !== undefined) {
          await postJson(`/api/sounds/edit?path=${encodeURIComponent(path)}`, spec);
        }
        stopIfPlaying(soundSrc(sound.path));
        await loadSounds();
      },
    });
  });
  remove.addEventListener("click", () => {
    if (!confirm(`Delete "${sound.name}"? The bot will stop playing it.`)) return;
    stopIfPlaying(soundSrc(sound.path));
    void api(`/api/sounds?path=${encodeURIComponent(sound.path)}`, { method: "DELETE" })
      .then(
        () => {
          toast(`Deleted ${sound.name}`);
          void loadSounds();
        },
        (/** @type {unknown} */ error) => {
          toast(errorMessage(error));
        },
      )
      .finally(refreshMe);
  });
  return row;
}

async function loadSounds() {
  try {
    const { sounds } = /** @type {{ sounds: Sound[] }} */ (await api("/api/sounds"));
    for (const folder of /** @type {const} */ (["uploaded", "recorded"])) {
      const items = sounds.filter((sound) => sound.folder === folder);
      byId(`${folder}-count`).textContent = String(items.length);
      byId(`${folder}-list`).replaceChildren(
        ...(items.length > 0
          ? items.map(soundRow)
          : [
              h(
                "li",
                { class: "empty" },
                folder === "uploaded"
                  ? "No uploaded sounds yet."
                  : "Add a recording from the Recordings tab and it shows up here.",
              ),
            ]),
      );
    }
    soundSelection.refresh();
  } catch (error) {
    toast(`Could not load sounds: ${errorMessage(error)}`);
  }
}

/** @param {File} file */
async function uploadFile(file) {
  const status = h("span", { class: "meta" }, "Uploading…");
  const item = h("li", {}, h("span", { class: "row-name" }, file.name), status);
  byId("uploads").append(item);
  try {
    await api(`/api/sounds?name=${encodeURIComponent(file.name)}`, {
      method: "PUT",
      body: file,
      headers: { "content-type": "application/octet-stream" },
    });
    item.remove();
    toast(`Added ${file.name}`);
  } catch (error) {
    status.textContent = errorMessage(error);
    item.classList.add("failed");
    setTimeout(() => {
      item.remove();
    }, 6000);
  }
}

/** @param {FileList | null | undefined} files */
function uploadAll(files) {
  if (files === null || files === undefined || files.length === 0) return;
  void Promise.all([...files].map(uploadFile))
    .then(loadSounds)
    .finally(refreshMe);
}

const dropzone = byId("dropzone");
const fileInput = /** @type {HTMLInputElement} */ (byId("file-input"));
fileInput.addEventListener("change", () => {
  uploadAll(fileInput.files);
  fileInput.value = "";
});
const soundsPanel = byId("tab-sounds");
soundsPanel.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropzone.classList.add("over");
});
soundsPanel.addEventListener("dragleave", (event) => {
  if (
    event.relatedTarget === null ||
    !soundsPanel.contains(/** @type {Node} */ (event.relatedTarget))
  ) {
    dropzone.classList.remove("over");
  }
});
soundsPanel.addEventListener("drop", (event) => {
  event.preventDefault();
  dropzone.classList.remove("over");
  uploadAll(event.dataTransfer?.files);
});

/* ---------- Voice settings ---------- */

/** @typedef {{ canPlay: boolean, recording: boolean, applied?: boolean }} VoiceSettings */

const recordingToggle = byId("recording-toggle");
/** @type {VoiceSettings | undefined} */
let voiceSettings;

/** @param {VoiceSettings} state */
function showVoiceSettings(state) {
  voiceSettings = state;
  document.body.classList.toggle("can-play-voice", state.canPlay);
  recordingToggle.setAttribute("aria-checked", String(state.recording));
  recordingToggle.removeAttribute("disabled");
  byId("recording-status").textContent = state.recording
    ? "On. Usher saves what people say in voice and transcribes it."
    : "Off. Usher isn't recording anyone. Existing recordings stay here.";
}

async function loadVoiceSettings() {
  try {
    showVoiceSettings(/** @type {VoiceSettings} */ (await api("/api/voice")));
  } catch (error) {
    byId("recording-status").textContent = `Could not load: ${errorMessage(error)}`;
  }
}

recordingToggle.addEventListener("click", () => {
  if (voiceSettings === undefined) return;
  recordingToggle.setAttribute("disabled", "");
  api("/api/voice", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recording: !voiceSettings.recording }),
  })
    .then((body) => {
      const state = /** @type {VoiceSettings} */ (body);
      showVoiceSettings(state);
      toast(
        state.applied === true
          ? `Recording ${state.recording ? "on" : "off"}`
          : "Saved. The bot isn't reachable right now, so it takes effect when the bot restarts.",
      );
    })
    .catch((/** @type {unknown} */ error) => {
      toast(errorMessage(error));
    })
    .finally(() => {
      recordingToggle.removeAttribute("disabled");
    });
});

byId("voice-stop").prepend(icon("stop"));
byId("voice-stop").addEventListener("click", () => {
  postJson("/api/soundboard/stop", {}).then(
    () => {
      toast("Stopped");
    },
    (/** @type {unknown} */ error) => {
      toast(errorMessage(error));
    },
  );
});

/* ---------- Music ---------- */

/**
 * @typedef {{ id: string, title: string, channel: string | null, durationMs: number }} YoutubeTrack
 * @typedef {YoutubeTrack & { queueId: number, requestedBy: { id: string, username: string } }} QueuedTrack
 * @typedef {"starting" | "playing" | "paused" | "held"} TrackStatus
 * @typedef {"off" | "queue" | "track"} LoopMode
 * @typedef {{ version: number, current: (QueuedTrack & { positionMs: number, status: TrackStatus }) | null,
 *   paused: boolean, loop: LoopMode, shuffle: boolean, volume: number, queue: QueuedTrack[],
 *   history: QueuedTrack[] }} MusicState
 */

const musicForm = /** @type {HTMLFormElement} */ (byId("music-form"));
const musicInput = /** @type {HTMLInputElement} */ (byId("music-input"));
const musicSubmit = /** @type {HTMLButtonElement} */ (byId("music-submit"));
const musicResults = byId("music-results");
const seekInput = /** @type {HTMLInputElement} */ (byId("now-seek"));
const volumeInput = /** @type {HTMLInputElement} */ (byId("music-volume"));
const shuffleButton = /** @type {HTMLButtonElement} */ (byId("music-shuffle"));
const previousButton = /** @type {HTMLButtonElement} */ (byId("music-previous"));
const musicPlayButton = /** @type {HTMLButtonElement} */ (byId("music-play"));
const skipCurrentButton = /** @type {HTMLButtonElement} */ (byId("music-skip"));
const loopButton = /** @type {HTMLButtonElement} */ (byId("music-loop"));
/** @type {MusicState | null} */
let music = null;
let musicLoadedAt = 0;
let seeking = false;
let volumeHeld = false;
let volumeSending = false;
/** @type {number | undefined} */
let volumeWanted;
let musicWatching = false;

/** @type {Record<LoopMode, { next: LoopMode, label: string }>} */
const LOOP_STEPS = {
  off: { next: "queue", label: "Loop is off. Loop the queue" },
  queue: { next: "track", label: "Looping the queue. Loop this song" },
  track: { next: "off", label: "Looping this song. Stop looping" },
};

/**
 * @param {HTMLElement} element
 * @param {keyof typeof ICONS} name
 * @param {string} label
 */
function setIcon(element, name, label) {
  element.replaceChildren(icon(name));
  element.setAttribute("aria-label", label);
  element.title = label;
}

setIcon(shuffleButton, "shuffle", "Shuffle");
setIcon(previousButton, "previous", "Previous song, or restart this one");
setIcon(musicPlayButton, "play", "Play");
setIcon(skipCurrentButton, "skip", "Skip");
setIcon(loopButton, "repeat", LOOP_STEPS.off.label);
byId("volume-icon").replaceChildren(icon("voice"));

/** @param {string} id */
function youtubeUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

/** @param {string} id */
function thumbnailUrl(id) {
  return `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}

/** @param {string} id */
function thumbnail(id) {
  return h("img", {
    class: "thumb",
    src: thumbnailUrl(id),
    alt: "",
    loading: "lazy",
    referrerpolicy: "no-referrer",
  });
}

/** @param {string} text */
function asYoutubeLink(text) {
  if (/^https?:\/\//i.test(text)) return text;
  return /^((www|m|music)\.)?(youtube\.com|youtu\.be)\//i.test(text)
    ? `https://${text}`
    : undefined;
}

/** @param {QueuedTrack} track */
function addedBy(track) {
  return track.requestedBy.id === myId ? "added by you" : `added by ${track.requestedBy.username}`;
}

/** @param {QueuedTrack} track */
function mine(track) {
  return track.requestedBy.id === myId;
}

/** @param {string} url */
async function queueLink(url) {
  const body = /** @type {{ queued: number, skipped: number, first: QueuedTrack | null }} */ (
    await postJson("/api/music/queue", { url })
  );
  const what =
    body.queued === 1 && body.first !== null ? body.first.title : plural(body.queued, "song");
  const skipped = body.skipped > 0 ? ` (${plural(body.skipped, "video")} skipped)` : "";
  toast(`Queued ${what}${skipped}`);
}

/**
 * @param {HTMLButtonElement} button
 * @param {string} url
 */
function queueFromButton(button, url) {
  button.disabled = true;
  queueLink(url)
    .catch((/** @type {unknown} */ error) => {
      toast(errorMessage(error));
    })
    .finally(() => {
      button.disabled = false;
    });
}

/** @param {string} url */
async function queueTyped(url) {
  musicSubmit.disabled = true;
  try {
    await queueLink(url);
    musicInput.value = "";
    closeSearch();
  } catch (error) {
    toast(errorMessage(error));
  } finally {
    musicSubmit.disabled = false;
  }
}

/**
 * @typedef {{ id: string, title: string, channel: string | null, verified: boolean,
 *   durationMs: number | null, views: number | null, description: string | null,
 *   blocked: "live" | "long" | "unknown" | null }} SearchResult
 * @typedef {{ results: SearchResult[], nextPage: number | null }} SearchPage
 */

const viewCount = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});
const BLOCKED_REASONS = {
  live: "Live streams can't be queued",
  long: "Over 15 minutes, too long to queue",
  unknown: "Length unknown, can't be queued",
};
const searchMore = /** @type {HTMLButtonElement} */ (byId("search-more"));
/** @type {{ query: string, nextPage: number | null, seen: Set<string> } | null} */
let search = null;
/** @type {(() => void) | null} */
let closePreview = null;

/**
 * @param {HTMLButtonElement} thumb
 * @param {SearchResult} result
 */
function openPreview(thumb, result) {
  closePreview?.();
  const frame = h("iframe", {
    class: "preview-frame",
    src: `https://www.youtube-nocookie.com/embed/${result.id}?autoplay=1&rel=0`,
    title: `Preview of ${result.title}`,
    allow: "autoplay; encrypted-media; picture-in-picture",
    referrerpolicy: "strict-origin-when-cross-origin",
    allowfullscreen: "",
  });
  thumb.replaceWith(frame);
  closePreview = () => {
    frame.replaceWith(thumb);
    closePreview = null;
  };
}

/** @param {SearchResult} result */
function resultItem(result) {
  const thumb = h(
    "button",
    { type: "button", class: "result-thumb", "aria-label": `Preview ${result.title}` },
    h("img", {
      src: thumbnailUrl(result.id),
      alt: "",
      loading: "lazy",
      referrerpolicy: "no-referrer",
    }),
    h("span", { class: "result-play" }, icon("play")),
  );
  if (result.durationMs !== null) {
    thumb.append(h("span", { class: "duration-badge" }, clock(result.durationMs / 1000)));
  } else if (result.blocked === "live") {
    thumb.append(h("span", { class: "duration-badge live" }, "LIVE"));
  }
  thumb.addEventListener("click", () => {
    openPreview(thumb, result);
  });
  const channel = h("span", {}, result.channel ?? "Unknown channel");
  if (result.verified)
    channel.append(" ", h("span", { class: "verified", title: "Verified" }, "✓"));
  const meta = h("span", { class: "meta result-meta" }, channel);
  if (result.views !== null) meta.append(` · ${viewCount.format(result.views)} views`);
  const actions = h("div", { class: "result-actions" });
  if (result.blocked === null) {
    const add = h("button", { type: "button", class: "pill" }, icon("add"), "Add to queue");
    add.addEventListener("click", () => {
      queueFromButton(add, youtubeUrl(result.id));
    });
    actions.append(add);
  } else {
    actions.append(h("span", { class: "meta" }, BLOCKED_REASONS[result.blocked]));
  }
  const body = h(
    "div",
    { class: "result-body" },
    h(
      "a",
      {
        class: "result-title",
        href: youtubeUrl(result.id),
        target: "_blank",
        rel: "noreferrer",
        title: result.title,
      },
      result.title,
    ),
    meta,
  );
  if (result.description !== null) {
    body.append(h("p", { class: "result-description" }, result.description));
  }
  body.append(actions);
  return h("li", { class: result.blocked === null ? "result" : "result blocked" }, thumb, body);
}

function closeSearch() {
  closePreview?.();
  search = null;
  byId("music-search").hidden = true;
  musicResults.replaceChildren();
}

/**
 * @param {string} query
 * @param {number} page
 */
async function searchMusic(query, page) {
  const first = page === 1;
  if (first) {
    closeSearch();
    search = { query, nextPage: null, seen: new Set() };
    byId("music-search").hidden = false;
    byId("search-summary").textContent = `Searching YouTube for "${query}"…`;
  }
  const current = search;
  if (current === null) return;
  musicSubmit.disabled = true;
  searchMore.disabled = true;
  searchMore.textContent = "Loading…";
  try {
    const body = /** @type {SearchPage} */ (
      await api(
        `/api/music/search?${new URLSearchParams({ q: query, page: String(page) }).toString()}`,
      )
    );
    if (search !== current) return;
    const fresh = body.results.filter((result) => !current.seen.has(result.id));
    for (const result of fresh) current.seen.add(result.id);
    current.nextPage = body.nextPage;
    musicResults.append(...fresh.map(resultItem));
    byId("search-summary").textContent =
      current.seen.size === 0 ? `No videos found for "${query}"` : `Results for "${query}"`;
  } catch (error) {
    toast(errorMessage(error));
    if (first && search === current) closeSearch();
  } finally {
    musicSubmit.disabled = false;
    searchMore.disabled = false;
    searchMore.textContent = "Show more results";
    searchMore.hidden = (search?.nextPage ?? null) === null;
  }
}

searchMore.addEventListener("click", () => {
  const next = search?.nextPage ?? null;
  if (search !== null && next !== null) void searchMusic(search.query, next);
});

byId("search-close").addEventListener("click", closeSearch);

musicForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = musicInput.value.trim();
  if (text === "") return;
  const link = asYoutubeLink(text);
  void (link === undefined ? searchMusic(text, 1) : queueTyped(link));
});

/**
 * @param {string} route
 * @param {unknown} body
 * @param {HTMLButtonElement | HTMLInputElement} [control]
 */
function musicAction(route, body, control) {
  if (control !== undefined) control.disabled = true;
  postJson(route, body)
    .then(
      (state) => {
        renderMusic(/** @type {MusicState} */ (state));
      },
      (/** @type {unknown} */ error) => {
        toast(errorMessage(error));
      },
    )
    .finally(() => {
      if (control !== undefined) control.disabled = false;
    });
}

/**
 * @param {QueuedTrack} track
 * @param {boolean} playing
 * @param {HTMLButtonElement} button
 */
function skipTrack(track, playing, button) {
  const verb = playing ? "Skip" : "Remove";
  if (!mine(track) && !confirmSpend("skip", `${verb} "${track.title}" (${addedBy(track)})`)) {
    return;
  }
  button.disabled = true;
  postJson("/api/music/skip", { queueId: track.queueId })
    .then(
      (body) => {
        toast(`${playing ? "Skipped" : "Removed"} ${track.title}${paidNote(body)}`);
      },
      (/** @type {unknown} */ error) => {
        toast(errorMessage(error));
      },
    )
    .finally(() => {
      button.disabled = false;
      refreshMe();
    });
}

/** @param {QueuedTrack} track */
function removeButton(track) {
  const button = iconButton("trash", `Remove ${track.title} from the queue`, "icon danger");
  button.addEventListener("click", () => {
    skipTrack(track, false, button);
  });
  return button;
}

/** @param {QueuedTrack} track */
function trackMeta(track) {
  return [track.channel, formatDuration(track.durationMs), addedBy(track)]
    .filter((part) => part !== null)
    .join(" · ");
}

/** @param {MusicState} state */
function playerLabel(state) {
  const { current } = state;
  if (current === null) {
    if (state.paused) return "Paused";
    return state.queue.length > 0 ? "Waiting for voice" : "Nothing playing";
  }
  if (state.paused) return "Paused";
  if (current.status === "starting") return "Starting…";
  if (current.status === "held") return "Waiting for a sound to finish";
  return "Now playing";
}

function positionMs() {
  const current = music?.current;
  if (current === undefined || current === null) return 0;
  const moving = current.status === "playing" && music?.paused !== true;
  const elapsed = moving ? Date.now() - musicLoadedAt : 0;
  return Math.min(current.durationMs, current.positionMs + elapsed);
}

function drawProgress() {
  const current = music?.current;
  if (current === undefined || current === null) return;
  const position = positionMs();
  byId("now-time").textContent = clock(position / 1000);
  if (!seeking) seekInput.value = String(Math.floor(position / 1000));
}

/** @param {MusicState} state */
function renderPlayer(state) {
  const { current } = state;
  const art = /** @type {HTMLImageElement} */ (byId("now-art"));
  const title = /** @type {HTMLAnchorElement} */ (byId("now-title"));
  byId("player").classList.toggle("idle", current === null);
  byId("now-label").textContent = playerLabel(state);
  if (current === null) {
    art.hidden = true;
    art.removeAttribute("src");
    title.textContent = state.queue.length > 0 ? "" : "Add a song above";
    title.removeAttribute("href");
    byId("now-meta").textContent = "";
    byId("now-time").textContent = "0:00";
    byId("now-duration").textContent = "0:00";
    seekInput.max = "0";
    seekInput.value = "0";
  } else {
    const src = thumbnailUrl(current.id);
    if (art.getAttribute("src") !== src) art.src = src;
    art.hidden = false;
    title.textContent = current.title;
    title.href = youtubeUrl(current.id);
    byId("now-meta").textContent = trackMeta(current);
    byId("now-duration").textContent = clock(current.durationMs / 1000);
    seekInput.max = String(Math.floor(current.durationMs / 1000));
  }
  const canSteer = current !== null && (isOwner || mine(current));
  seekInput.disabled = !canSteer;
  seekInput.title = canSteer ? "Seek" : "Only the person who added this song can seek";
  previousButton.disabled = current === null ? state.history.length === 0 : !canSteer;
  const resumable = state.paused || current !== null;
  musicPlayButton.disabled = !resumable;
  const showPlay = state.paused || current === null;
  setIcon(musicPlayButton, showPlay ? "play" : "pause", showPlay ? "Resume" : "Pause");
  skipCurrentButton.disabled = current === null;
  shuffleButton.setAttribute("aria-pressed", String(state.shuffle));
  shuffleButton.title = state.shuffle ? "Shuffle is on" : "Shuffle";
  loopButton.setAttribute("aria-pressed", String(state.loop !== "off"));
  setIcon(
    loopButton,
    state.loop === "track" ? "repeatOne" : "repeat",
    LOOP_STEPS[state.loop].label,
  );
  if (!volumeHeld && !volumeSending && volumeWanted === undefined) {
    volumeInput.value = String(state.volume);
    volumeInput.title = `Volume ${state.volume}%`;
  }
  drawProgress();
}

/** @param {MusicState} state */
function renderQueue(state) {
  byId("queue-count").textContent = String(state.queue.length);
  byId("queue-clear").hidden = state.queue.length === 0;
  byId("music-queue").replaceChildren(
    ...(state.queue.length === 0
      ? [h("li", { class: "empty" }, "The queue is empty.")]
      : state.queue.map((track, index) => {
          const row = h(
            "li",
            { class: "row music-row" },
            h("span", { class: "queue-index meta" }, String(index + 1)),
            thumbnail(track.id),
            h(
              "div",
              { class: "row-main" },
              h("span", { class: "row-name", title: track.title }, track.title),
              h("span", { class: "meta" }, trackMeta(track)),
            ),
          );
          if (isOwner) {
            const up = iconButton("up", `Move ${track.title} up`);
            const down = iconButton("down", `Move ${track.title} down`);
            up.disabled = index === 0;
            down.disabled = index === state.queue.length - 1;
            up.addEventListener("click", () => {
              musicAction("/api/music/move", { queueId: track.queueId, index: index - 1 }, up);
            });
            down.addEventListener("click", () => {
              musicAction("/api/music/move", { queueId: track.queueId, index: index + 1 }, down);
            });
            row.append(up, down);
          }
          row.append(removeButton(track));
          return row;
        })),
  );
}

/** @param {MusicState} state */
function renderHistory(state) {
  byId("music-history-box").hidden = state.history.length === 0;
  byId("music-history").replaceChildren(
    ...state.history.map((track) => {
      const again = h("button", { type: "button", class: "pill" }, icon("add"), "Add again");
      again.addEventListener("click", () => {
        queueFromButton(again, youtubeUrl(track.id));
      });
      return h(
        "li",
        { class: "row music-row" },
        thumbnail(track.id),
        h(
          "div",
          { class: "row-main" },
          h("span", { class: "row-name", title: track.title }, track.title),
          h("span", { class: "meta" }, trackMeta(track)),
        ),
        again,
      );
    }),
  );
}

/** @param {MusicState} state */
function renderMusic(state) {
  if (music !== null && state.version < music.version) return;
  music = state;
  musicLoadedAt = Date.now();
  byId("music-error").hidden = true;
  renderPlayer(state);
  renderQueue(state);
  renderHistory(state);
}

/** @param {unknown} error */
function showMusicError(error) {
  byId("music-error").hidden = false;
  byId("music-error").textContent = `Could not reach the music player: ${errorMessage(error)}`;
}

async function watchMusic() {
  if (musicWatching) return;
  musicWatching = true;
  try {
    while (activeTab === "music" && !document.hidden) {
      try {
        const after = music === null ? "" : `?after=${String(music.version)}`;
        renderMusic(/** @type {MusicState} */ (await api(`/api/music${after}`)));
      } catch (error) {
        showMusicError(error);
        await new Promise((resolve) => window.setTimeout(resolve, 5_000));
      }
    }
  } finally {
    musicWatching = false;
  }
}

shuffleButton.addEventListener("click", () => {
  musicAction("/api/music/shuffle", { shuffle: music?.shuffle !== true }, shuffleButton);
});

loopButton.addEventListener("click", () => {
  musicAction("/api/music/loop", { mode: LOOP_STEPS[music?.loop ?? "off"].next }, loopButton);
});

musicPlayButton.addEventListener("click", () => {
  const paused = music?.paused === true || music?.current === null;
  musicAction("/api/music/pause", { paused: !paused }, musicPlayButton);
});

previousButton.addEventListener("click", () => {
  musicAction("/api/music/previous", {}, previousButton);
});

skipCurrentButton.addEventListener("click", () => {
  const current = music?.current;
  if (current !== undefined && current !== null) skipTrack(current, true, skipCurrentButton);
});

seekInput.addEventListener("input", () => {
  seeking = true;
  byId("now-time").textContent = clock(Number(seekInput.value));
});

seekInput.addEventListener("change", () => {
  seeking = false;
  musicAction("/api/music/seek", { positionMs: Number(seekInput.value) * 1000 });
});

function sendVolume() {
  if (volumeSending || volumeWanted === undefined) return;
  const volume = volumeWanted;
  volumeWanted = undefined;
  volumeSending = true;
  postJson("/api/music/volume", { volume })
    .then(
      (state) => {
        if (volumeWanted === undefined && !volumeHeld)
          renderMusic(/** @type {MusicState} */ (state));
      },
      (/** @type {unknown} */ error) => {
        toast(errorMessage(error));
      },
    )
    .finally(() => {
      volumeSending = false;
      sendVolume();
    });
}

volumeInput.addEventListener("input", () => {
  volumeWanted = Number(volumeInput.value);
  volumeInput.title = `Volume ${volumeInput.value}%`;
  sendVolume();
});
volumeInput.addEventListener("pointerdown", () => {
  volumeHeld = true;
});
for (const type of ["pointerup", "pointercancel", "change"]) {
  volumeInput.addEventListener(type, () => {
    volumeHeld = false;
  });
}

byId("queue-clear").addEventListener("click", () => {
  if (!confirm("Clear every song waiting in the queue?")) return;
  postJson("/api/music/clear", {}).catch((/** @type {unknown} */ error) => {
    toast(errorMessage(error));
  });
});

document.addEventListener("visibilitychange", () => {
  if (activeTab === "music" && !document.hidden) void watchMusic();
});
window.setInterval(drawProgress, 1_000);

/* ---------- Recordings ---------- */

/** @type {string | undefined} */
let userFilter;
/** @type {number | null} */
let nextBefore = null;

const clipSelection = createSelection({
  container: byId("clip-list"),
  bar: byId("clips-selection"),
  noun: "recording",
  onDelete: async (keys) => {
    const ids = keys.map(Number);
    for (const id of ids) stopIfPlaying(clipSrc(id));
    const { deleted } = /** @type {{ deleted: number }} */ (
      await postJson("/api/recordings/delete", { ids })
    );
    for (const key of keys) byId("clip-list").querySelector(`[data-key="${key}"]`)?.remove();
    toast(`Deleted ${plural(deleted, "recording")}`);
    if (byId("clip-list").querySelector("[data-key]") === null) await loadRecordings(true);
    else await loadUsers();
  },
});

/** @param {number} id */
function clipSrc(id) {
  return `/api/recordings/${id}/audio`;
}

/** @param {string | null | undefined} url @param {string} name */
function avatar(url, name) {
  if (url === null || url === undefined) {
    return h(
      "span",
      { class: "avatar fallback", "aria-hidden": "true" },
      name.slice(0, 1).toUpperCase(),
    );
  }
  return h("img", {
    class: "avatar",
    src: url,
    alt: "",
    loading: "lazy",
    referrerpolicy: "no-referrer",
  });
}

async function loadUsers() {
  const { users } = /** @type {{ users: VoiceUser[] }} */ (await api("/api/recordings/users"));
  const chip = (/** @type {VoiceUser | undefined} */ user) => {
    const selected = user?.userId === userFilter;
    const button = h(
      "button",
      { type: "button", class: "chip", "aria-pressed": String(selected) },
      ...(user === undefined
        ? ["Everyone"]
        : [
            avatar(user.avatarUrl, user.username),
            user.username,
            h("span", { class: "count" }, String(user.clipCount)),
          ]),
    );
    button.addEventListener("click", () => {
      userFilter = user?.userId;
      clipSelection.clear();
      void loadRecordings(true);
    });
    return button;
  };
  byId("user-filter").replaceChildren(chip(undefined), ...users.map(chip));
}

/** @param {Clip} clip */
function transcriptView(clip) {
  if (clip.transcriptStatus === "failed") {
    return h("p", { class: "transcript muted" }, "Transcription failed");
  }
  if (clip.transcript === null || clip.transcript === "") {
    return h("p", { class: "transcript muted" }, "No speech detected");
  }
  return h("p", { class: "transcript clamped" }, `“${clip.transcript}”`);
}

/** @param {HTMLElement} root */
function addShowMore(root) {
  for (const text of root.querySelectorAll(".transcript.clamped")) {
    if (text.nextElementSibling?.classList.contains("more-toggle") === true) continue;
    if (text.scrollHeight <= text.clientHeight + 1) continue;
    const toggle = h("button", { type: "button", class: "more-toggle" }, "Show more");
    toggle.addEventListener("click", () => {
      const expanded = !text.classList.toggle("clamped");
      toggle.textContent = expanded ? "Show less" : "Show more";
    });
    text.after(toggle);
  }
}

/** @param {Clip} clip */
function clipCard(clip) {
  const add = h("button", { type: "button", class: "pill" });
  const setAdded = (/** @type {boolean} */ added) => {
    add.replaceChildren(icon(added ? "check" : "add"), added ? "In sounds" : "Add to sounds");
    add.disabled = added;
    add.classList.toggle("done", added);
  };
  setAdded(clip.soundFile !== null);
  const remove = iconButton("trash", "Delete recording", "icon danger");
  add.addEventListener("click", () => {
    if (!confirmSpend("add", "Add this recording to sounds")) return;
    add.disabled = true;
    void api(`/api/recordings/${clip.id}/sound`, { method: "POST" })
      .then(
        (body) => {
          setAdded(true);
          if (!isOwner) remove.remove();
          const name = /** @type {{ path: string }} */ (body).path.replace(/^recorded\//, "");
          toast(`Added as ${name}${paidNote(body)}`);
        },
        (/** @type {unknown} */ error) => {
          add.disabled = false;
          toast(errorMessage(error));
        },
      )
      .finally(refreshMe);
  });

  const card = h("li", {
    class: "clip",
    "data-key": String(clip.id),
    ...(clip.favorite ? { "data-favorite": "" } : {}),
  });
  const { button, wave } = trackControls(card, {
    src: clipSrc(clip.id),
    durationMs: clip.durationMs,
    peaks: clip.peaks,
    peaksUrl: `/api/recordings/${clip.id}/peaks`,
  });
  remove.addEventListener("click", () => {
    if (!confirmRemove(clip)) return;
    stopIfPlaying(clipSrc(clip.id));
    void api(`/api/recordings/${clip.id}`, { method: "DELETE" })
      .then(
        (body) => {
          card.remove();
          clipSelection.refresh();
          void loadUsers();
          if (!isOwner) toast(`Deleted${paidNote(body)}`);
        },
        (/** @type {unknown} */ error) => {
          toast(errorMessage(error));
        },
      )
      .finally(refreshMe);
  });
  const header = h(
    "div",
    { class: "clip-head" },
    h("span", { class: "username" }, clip.username),
    h(
      "time",
      { datetime: new Date(clip.startedAtMs).toISOString() },
      timeFormat.format(clip.startedAtMs),
    ),
  );
  if (!isOwner) {
    const controls = clip.soundFile === null ? [button, wave, add, remove] : [button, wave, add];
    card.append(
      avatar(clip.avatarUrl, clip.username),
      h(
        "div",
        { class: "clip-main" },
        header,
        transcriptView(clip),
        h("div", { class: "player" }, ...controls),
      ),
    );
    return card;
  }

  const edit = iconButton("edit", "Edit recording");
  const star = starButton(clip.favorite, "this recording", async (favorite) => {
    await api(`/api/recordings/${clip.id}/favorite`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ favorite }),
    });
    card.toggleAttribute("data-favorite", favorite);
    placeClipCard(card);
  });
  card.append(
    selectBox(`Select recording of ${clip.username}`),
    avatar(clip.avatarUrl, clip.username),
    h(
      "div",
      { class: "clip-main" },
      header,
      transcriptView(clip),
      h("div", { class: "player" }, button, wave, add, star, edit, remove),
    ),
  );
  edit.addEventListener("click", () => {
    openEditor({
      title: `Edit recording of ${clip.username}`,
      subtitle: timeFormat.format(clip.startedAtMs),
      src: clipSrc(clip.id),
      durationMs: clip.durationMs,
      peaks: clip.peaks,
      peaksUrl: `/api/recordings/${clip.id}/peaks`,
      previewUrl: `/api/recordings/${clip.id}/preview`,
      save: async (spec) => {
        if (spec === undefined) return;
        const { clip: edited } = /** @type {{ clip: Clip }} */ (
          await postJson(`/api/recordings/${clip.id}/edit`, spec)
        );
        stopIfPlaying(clipSrc(clip.id));
        const fresh = clipCard(edited);
        card.replaceWith(fresh);
        clipSelection.refresh();
        requestAnimationFrame(() => {
          addShowMore(fresh);
        });
      },
    });
  });
  return card;
}

/** @param {Clip} clip */
function confirmRemove(clip) {
  const status = memberStatus;
  if (isOwner || status === null) return confirm(`Delete this recording of ${clip.username}?`);
  if (clip.userId === myId) return confirm("Delete this recording of you? Your own are free.");
  const { free, freeLeftToday } = status.remove;
  if (free) {
    return confirm(
      `Delete this recording of ${clip.username}? That uses 1 of your ${freeLeftToday} free deletes left today.`,
    );
  }
  return confirmSpend("remove", `Delete this recording of ${clip.username}`);
}

/** @param {boolean} reset */
async function loadRecordings(reset) {
  const list = byId("clip-list");
  const more = byId("load-more");
  try {
    if (reset) {
      nextBefore = null;
      await loadUsers();
    }
    const params = new URLSearchParams({ limit: "50" });
    if (userFilter !== undefined) params.set("user", userFilter);
    if (!reset && nextBefore !== null) params.set("before", String(nextBefore));
    const page = /** @type {{ favorites: Clip[], clips: Clip[], nextBefore: number | null }} */ (
      await api(`/api/recordings?${params.toString()}`)
    );
    const cards = [...page.favorites, ...page.clips].map(clipCard);
    if (reset) {
      list.replaceChildren(
        ...(cards.length > 0 ? cards : [h("li", { class: "empty" }, "No recordings yet.")]),
      );
    } else {
      list.append(...cards);
    }
    requestAnimationFrame(() => {
      addShowMore(list);
    });
    nextBefore = page.nextBefore;
    more.hidden = nextBefore === null;
    clipSelection.refresh();
  } catch (error) {
    toast(`Could not load recordings: ${errorMessage(error)}`);
  }
}

/** @param {HTMLElement} card */
function placeClipCard(card) {
  const list = byId("clip-list");
  const id = Number(card.getAttribute("data-key"));
  const favorite = card.hasAttribute("data-favorite");
  const next = [...list.querySelectorAll(".clip")].find((other) => {
    if (other === card) return false;
    const otherFavorite = other.hasAttribute("data-favorite");
    const older = Number(other.getAttribute("data-key")) < id;
    return favorite ? !otherFavorite || older : !otherFavorite && older;
  });
  if (next !== undefined) list.insertBefore(card, next);
  else if (!favorite && nextBefore !== null) card.remove();
  else list.append(card);
  clipSelection.refresh();
}

byId("load-more").addEventListener("click", () => {
  void loadRecordings(false);
});

/* ---------- Editor ---------- */

/**
 * @typedef {{ title: string, subtitle: string, src: string, durationMs: number,
 *   peaks?: number[] | null, peaksUrl: string, previewUrl: string, name?: string,
 *   save: (spec: EditSpec | undefined, name: string | undefined) => Promise<void> }} EditTarget
 */

const MIN_KEEP_MS = 200;
const editorDialog = /** @type {HTMLDialogElement} */ (byId("editor"));
const editorCanvas = /** @type {HTMLCanvasElement} */ (byId("editor-canvas"));
const startInput = /** @type {HTMLInputElement} */ (byId("editor-start"));
const endInput = /** @type {HTMLInputElement} */ (byId("editor-end"));
const nameInput = /** @type {HTMLInputElement} */ (byId("editor-name"));
const clarityInput = /** @type {HTMLInputElement} */ (byId("editor-clarity"));
const playButton = /** @type {HTMLButtonElement} */ (byId("editor-play"));
const saveButton = /** @type {HTMLButtonElement} */ (byId("editor-save"));
const editorAudio = new Audio();
editorAudio.preload = "auto";

/** @type {EditTarget | undefined} */
let editing;
/** @type {number[]} */
let editPeaks = [];
let selection = { startMs: 0, endMs: 0 };
/** @type {{ key: string, url: string } | undefined} */
let renderedPreview;
/** @type {{ offsetMs: number, stopAtMs: number } | undefined} */
let editorPlayback;
let editorFrame = 0;
let busy = false;

/** @returns {NoiseLevel} */
function noiseLevel() {
  const checked = editorDialog.querySelector('input[name="noise"]:checked');
  const value = checked instanceof HTMLInputElement ? checked.value : "off";
  return value === "light" || value === "strong" ? value : "off";
}

/** @returns {EditSpec} */
function editSpec() {
  return {
    startMs: Math.round(selection.startMs),
    endMs: Math.round(selection.endMs),
    noise: noiseLevel(),
    clarity: clarityInput.checked,
  };
}

/** @param {EditSpec} spec */
function hasFilters(spec) {
  return spec.noise !== "off" || spec.clarity;
}

/** @param {number} ms */
function preciseClock(ms) {
  const seconds = ms / 1000;
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, "0")}`;
}

function drawEditor() {
  if (editing === undefined) return;
  const width = editorCanvas.clientWidth;
  const height = editorCanvas.clientHeight;
  if (width === 0 || height === 0) return;
  const ratio = window.devicePixelRatio || 1;
  if (editorCanvas.width !== Math.round(width * ratio))
    editorCanvas.width = Math.round(width * ratio);
  if (editorCanvas.height !== Math.round(height * ratio)) {
    editorCanvas.height = Math.round(height * ratio);
  }
  const context = editorCanvas.getContext("2d");
  if (context === null) return;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);

  const total = Math.max(1, editing.durationMs);
  const startX = (selection.startMs / total) * width;
  const endX = (selection.endMs / total) * width;
  context.fillStyle = colors.selection;
  context.fillRect(startX, 0, endX - startX, height);

  const bar = 2;
  const step = 3;
  const count = Math.max(1, Math.floor((width + step - bar) / step));
  for (let i = 0; i < count; i++) {
    const level = barLevel(editPeaks, i, count);
    const barHeight = Math.max(2, level * (height - 8));
    const x = i * step;
    const inside = x + bar / 2 >= startX && x + bar / 2 <= endX;
    context.globalAlpha = inside ? 1 : 0.35;
    context.fillStyle = inside ? colors.played : colors.rest;
    context.fillRect(x, (height - barHeight) / 2, bar, barHeight);
  }
  context.globalAlpha = 1;

  context.fillStyle = colors.played;
  for (const x of [startX, endX]) {
    const left = Math.min(width - 2, Math.max(0, x - 1));
    context.fillRect(left, 0, 2, height);
    context.fillRect(Math.min(width - 8, Math.max(0, x - 4)), height / 2 - 12, 8, 24);
  }

  if (editorPlayback !== undefined) {
    const atMs = editorPlayback.offsetMs + editorAudio.currentTime * 1000;
    context.fillStyle = colors.head;
    context.fillRect(Math.min(width - 1, (atMs / total) * width), 0, 1, height);
  }

  startInput.value = (selection.startMs / 1000).toFixed(1);
  endInput.value = (selection.endMs / 1000).toFixed(1);
  byId("editor-length").textContent =
    `Keeping ${preciseClock(selection.endMs - selection.startMs)} of ${preciseClock(total)}`;
}

function showPlayState() {
  const playing = editorPlayback !== undefined;
  playButton.replaceChildren(icon(playing ? "stop" : "play"), playing ? "Stop" : "Preview");
}

function stopEditorPlayback() {
  editorPlayback = undefined;
  editorAudio.pause();
  cancelAnimationFrame(editorFrame);
  showPlayState();
  drawEditor();
}

function editorTick() {
  if (editorPlayback === undefined) return;
  const atMs = editorPlayback.offsetMs + editorAudio.currentTime * 1000;
  if (atMs >= editorPlayback.stopAtMs || editorAudio.ended) {
    stopEditorPlayback();
    return;
  }
  drawEditor();
  editorFrame = requestAnimationFrame(editorTick);
}

/** @param {string} src @param {number} fromSeconds */
async function playInEditor(src, fromSeconds) {
  if (editorAudio.getAttribute("src") !== src) editorAudio.src = src;
  if (editorAudio.readyState < HTMLMediaElement.HAVE_METADATA) {
    await new Promise((resolve, reject) => {
      editorAudio.addEventListener("loadedmetadata", resolve, { once: true });
      editorAudio.addEventListener("error", reject, { once: true });
    });
  }
  editorAudio.currentTime = fromSeconds;
  await editorAudio.play();
}

async function previewEdit() {
  const target = editing;
  if (target === undefined) return;
  const spec = editSpec();
  audio.pause();
  /** @type {{ offsetMs: number, stopAtMs: number }} */
  let playback;
  if (!hasFilters(spec)) {
    playback = { offsetMs: 0, stopAtMs: spec.endMs };
    editorPlayback = playback;
    showPlayState();
    await playInEditor(target.src, spec.startMs / 1000);
  } else {
    const key = JSON.stringify(spec);
    let preview = renderedPreview;
    if (preview?.key !== key) {
      playButton.disabled = true;
      playButton.replaceChildren("Rendering…");
      try {
        const { url } = /** @type {{ url: string }} */ (await postJson(target.previewUrl, spec));
        preview = { key, url };
      } finally {
        playButton.disabled = false;
        showPlayState();
      }
      if (editing !== target || JSON.stringify(editSpec()) !== key) return;
      renderedPreview = preview;
    }
    playback = { offsetMs: spec.startMs, stopAtMs: Number.POSITIVE_INFINITY };
    editorPlayback = playback;
    showPlayState();
    await playInEditor(preview.url, 0);
  }
  if (editorPlayback !== playback) {
    editorAudio.pause();
    return;
  }
  cancelAnimationFrame(editorFrame);
  editorFrame = requestAnimationFrame(editorTick);
}

playButton.addEventListener("click", () => {
  if (editorPlayback !== undefined) {
    stopEditorPlayback();
    return;
  }
  previewEdit().catch((/** @type {unknown} */ error) => {
    stopEditorPlayback();
    if (error instanceof DOMException && error.name === "AbortError") return;
    toast(`Could not preview: ${errorMessage(error)}`);
  });
});

editorAudio.addEventListener("ended", () => {
  if (editorPlayback !== undefined) stopEditorPlayback();
});

function selectionChanged() {
  if (editorPlayback !== undefined) stopEditorPlayback();
  else drawEditor();
}

/** @param {"startMs" | "endMs"} edge @param {number} ms */
function moveEdge(edge, ms) {
  if (editing === undefined) return;
  const total = editing.durationMs;
  if (edge === "startMs") {
    selection.startMs = Math.min(Math.max(0, ms), selection.endMs - MIN_KEEP_MS);
  } else {
    selection.endMs = Math.max(Math.min(total, ms), selection.startMs + MIN_KEEP_MS);
  }
  selectionChanged();
}

/** @type {"startMs" | "endMs" | undefined} */
let dragging;
/** @param {PointerEvent} event */
function msAt(event) {
  const rect = editorCanvas.getBoundingClientRect();
  const fraction = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0;
  return Math.min(1, Math.max(0, fraction)) * (editing?.durationMs ?? 0);
}
editorCanvas.addEventListener("pointerdown", (event) => {
  if (editing === undefined) return;
  const ms = msAt(event);
  dragging =
    Math.abs(ms - selection.startMs) <= Math.abs(ms - selection.endMs) ? "startMs" : "endMs";
  editorCanvas.setPointerCapture(event.pointerId);
  moveEdge(dragging, ms);
});
editorCanvas.addEventListener("pointermove", (event) => {
  if (dragging !== undefined && editorCanvas.hasPointerCapture(event.pointerId)) {
    moveEdge(dragging, msAt(event));
  }
});
editorCanvas.addEventListener("pointerup", () => {
  dragging = undefined;
});

for (const [input, edge] of /** @type {const} */ ([
  [startInput, "startMs"],
  [endInput, "endMs"],
])) {
  input.addEventListener("change", () => {
    const seconds = Number(input.value);
    if (Number.isFinite(seconds)) moveEdge(edge, seconds * 1000);
    else drawEditor();
  });
}
for (const input of editorDialog.querySelectorAll('input[name="noise"], #editor-clarity')) {
  input.addEventListener("change", selectionChanged);
}
new ResizeObserver(drawEditor).observe(editorCanvas);

/** @param {EditTarget} target */
function openEditor(target) {
  audio.pause();
  editing = target;
  editPeaks = target.peaks ?? [];
  selection = { startMs: 0, endMs: target.durationMs };
  renderedPreview = undefined;
  editorAudio.removeAttribute("src");
  byId("editor-title").textContent = target.title;
  byId("editor-subtitle").textContent = target.subtitle;
  byId("editor-name-field").hidden = target.name === undefined;
  nameInput.value = target.name ?? "";
  const off = editorDialog.querySelector('input[name="noise"][value="off"]');
  if (off instanceof HTMLInputElement) off.checked = true;
  clarityInput.checked = false;
  saveButton.disabled = false;
  saveButton.textContent = "Save";
  showPlayState();
  editorDialog.showModal();
  drawEditor();
  if (target.peaks === undefined || target.peaks === null) {
    void api(target.peaksUrl).then(
      (body) => {
        if (editing !== target) return;
        editPeaks = /** @type {{ peaks: number[] }} */ (body).peaks;
        drawEditor();
      },
      () => undefined,
    );
  }
}

editorDialog.addEventListener("close", () => {
  stopEditorPlayback();
  editorAudio.removeAttribute("src");
  editing = undefined;
});

editorDialog.addEventListener("cancel", (event) => {
  if (busy) event.preventDefault();
});

function commitTimeInputs() {
  for (const [input, edge] of /** @type {const} */ ([
    [startInput, "startMs"],
    [endInput, "endMs"],
  ])) {
    const seconds = Number(input.value);
    if (Number.isFinite(seconds) && Math.round(seconds * 1000) !== Math.round(selection[edge])) {
      moveEdge(edge, seconds * 1000);
    }
  }
}

function saveEdit() {
  const target = editing;
  if (target === undefined || busy) return;
  commitTimeInputs();
  const spec = editSpec();
  const trims = spec.startMs > 0 || spec.endMs < target.durationMs;
  const audioChange = trims || hasFilters(spec) ? spec : undefined;
  const typedName = nameInput.value.trim();
  const name =
    target.name !== undefined && typedName !== "" && typedName !== target.name
      ? typedName
      : undefined;
  if (audioChange === undefined && name === undefined) {
    editorDialog.close();
    return;
  }
  busy = true;
  stopEditorPlayback();
  saveButton.disabled = true;
  saveButton.textContent = "Saving…";
  target.save(audioChange, name).then(
    () => {
      busy = false;
      editorDialog.close();
      toast("Saved");
    },
    (/** @type {unknown} */ error) => {
      busy = false;
      saveButton.disabled = false;
      saveButton.textContent = "Save";
      toast(`Could not save: ${errorMessage(error)}`);
    },
  );
}

byId("editor-form").addEventListener("submit", (event) => {
  event.preventDefault();
  saveEdit();
});

editorDialog.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  const target = /** @type {Element} */ (event.target);
  if (target.closest("button, textarea") !== null) return;
  event.preventDefault();
  saveEdit();
});

byId("editor-cancel").addEventListener("click", () => {
  if (!busy) editorDialog.close();
});

/* ---------- Keyboard ---------- */

document.addEventListener("keydown", (event) => {
  const target = /** @type {Element} */ (event.target);
  if (!isOwner || editorDialog.open) return;
  if (target.closest("input, textarea, [contenteditable]") !== null) return;
  if (activeTab === "music") return;
  const selection = activeTab === "sounds" ? soundSelection : clipSelection;
  if (event.key === "Escape" && selection.size() > 0) {
    selection.clear();
  } else if ((event.key === "Delete" || event.key === "Backspace") && selection.size() > 0) {
    event.preventDefault();
    selection.remove();
  } else if (event.key === "a" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    selection.selectAll();
  }
});

/* ---------- Start ---------- */

/** @type {string | null} */
let savedTab = null;
try {
  savedTab = localStorage.getItem("usher-tab");
} catch {
  /* storage unavailable */
}
try {
  await loadMe();
} catch (error) {
  toast(`Could not load your account: ${errorMessage(error)}`);
}
showTab(tabName(savedTab));
void loadVoiceSettings();
