// Live labels for people, cars and other everyday objects.
// Uses Google's MediaPipe object detector (EfficientDet-Lite0, 80 kinds of object), which runs
// entirely on the phone: camera frames are never uploaded. The model (~5 MB) downloads the first
// time labels are turned on.
// It says *what* something is ("person", "car", "dog"), never *who* a person is.

const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';

const detect = {
  on: false, detector: null, loading: null, timer: null, last: [],
  boxes: document.getElementById('boxes'),
};

// Friendlier names for some of the model's labels.
const NAMES = { 'cell phone': 'phone', 'tv': 'TV', 'dining table': 'table', 'potted plant': 'plant', 'sports ball': 'ball', 'motorcycle': 'motorbike' };
const COLORS = { person: '#ffd60a', car: '#30d158', truck: '#30d158', bus: '#30d158', motorcycle: '#30d158', bicycle: '#30d158' };

async function loadDetector() {
  const { FilesetResolver, ObjectDetector } = await import(MP + '/vision_bundle.mjs');
  const files = await FilesetResolver.forVisionTasks(MP + '/wasm');
  const make = delegate => ObjectDetector.createFromOptions(files, {
    baseOptions: { modelAssetPath: MODEL, delegate },
    runningMode: 'VIDEO', scoreThreshold: 0.45, maxResults: 12,
  });
  try { return await make('GPU'); } catch { return await make('CPU'); }
}

async function setDetect(on) {
  detect.on = on;
  $('detectBtn').setAttribute('aria-pressed', String(on));
  if (!on) { clearInterval(detect.timer); detect.timer = null; detect.last = []; drawBoxes(); return; }
  if (!detect.detector) {
    showMsg('Loading object labels…', 20000);
    try { detect.detector = await (detect.loading ??= loadDetector()); }
    catch (e) {
      detect.loading = null; detect.on = false; $('detectBtn').setAttribute('aria-pressed', 'false');
      return showMsg('Could not load object labels (needs internet the first time): ' + (e.message || e), 6000);
    }
    $('msg').hidden = true;
    if (!detect.on) return;
  }
  clearInterval(detect.timer);
  detect.timer = setInterval(runDetect, 120);   // ~8 times a second is plenty and saves battery
}
$('detectBtn').onclick = () => setDetect(!detect.on);

let lastTs = 0;
function runDetect() {
  // Only while the viewfinder is live (not in the gallery, not in the background).
  if (!detect.detector || raf == null || !video.videoWidth || video.readyState < 2) return;
  const ts = Math.max(performance.now(), lastTs + 1); lastTs = ts;
  try { detect.last = detect.detector.detectForVideo(video, ts).detections || []; }
  catch (e) { console.warn(e); detect.last = []; }
  drawBoxes();
}

// Map a point in the camera image (pixels) to the frame on screen (0..1), undoing crop, zoom and mirror.
function toFrame(x, y) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const [cx, cy] = cropFraction(vw, vh, frameAspect()), z = digitalZoom();
  let fx = 0.5 + (x / vw - 0.5) / (cx / z), fy = 0.5 + (y / vh - 0.5) / (cy / z);
  if (state.mirror) fx = 1 - fx;
  return [fx, fy];
}

function drawBoxes() {
  const c = detect.boxes, r = frame.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
  if (c.width !== Math.round(r.width * dpr) || c.height !== Math.round(r.height * dpr)) {
    c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr);
  }
  const x = c.getContext('2d');
  x.clearRect(0, 0, c.width, c.height);
  if (!detect.on) return;
  const W = c.width, H = c.height, font = Math.round(13 * dpr);
  x.font = `600 ${font}px -apple-system, system-ui, sans-serif`;
  x.lineWidth = 2 * dpr;
  for (const d of detect.last) {
    const b = d.boundingBox, cat = d.categories?.[0];
    if (!b || !cat) continue;
    const [ax, ay] = toFrame(b.originX, b.originY), [bx, by] = toFrame(b.originX + b.width, b.originY + b.height);
    let x0 = Math.min(ax, bx) * W, x1 = Math.max(ax, bx) * W, y0 = Math.min(ay, by) * H, y1 = Math.max(ay, by) * H;
    x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W, x1); y1 = Math.min(H, y1);
    if (x1 - x0 < 4 || y1 - y0 < 4) continue;   // zoomed out of view
    const name = cat.categoryName, color = COLORS[name] || '#64d2ff';
    const label = `${NAMES[name] || name} ${Math.round(cat.score * 100)}%`;
    x.strokeStyle = color; x.strokeRect(x0, y0, x1 - x0, y1 - y0);
    const tw = x.measureText(label).width + 10 * dpr, th = font + 8 * dpr;
    const ly = y0 - th >= 0 ? y0 - th : y0;
    x.fillStyle = color; x.fillRect(x0, ly, tw, th);
    x.fillStyle = '#000'; x.fillText(label, x0 + 5 * dpr, ly + font + 2 * dpr);
  }
  // Short spoken-style summary for screen readers, e.g. "2 people, 1 car".
  const counts = {};
  for (const d of detect.last) { const n = d.categories?.[0]?.categoryName; if (n) counts[n] = (counts[n] || 0) + 1; }
  c.setAttribute('aria-label', Object.entries(counts).map(([n, k]) => { const w = NAMES[n] || n; return `${k} ${k === 1 ? w : n === 'person' ? 'people' : w + 's'}`; }).join(', ') || 'Nothing recognised');
}
