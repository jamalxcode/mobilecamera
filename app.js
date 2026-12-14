// Simple mobile camera.
// The viewfinder and saved photos go through the same WebGL renderer, so what you
// frame is exactly what you get, and effects (effects.js) apply to both.
const $ = id => document.getElementById(id);
const video = $('video');
let recorder = null, recTick = null, mic = null;   // video recording state

const state = {
  started: false,
  facing: 'environment',
  stream: null, track: null, imageCapture: null,
  zoom: 1, hwZoom: null, minZoom: 1, maxZoom: 8,
  lenses: [], lens: null,   // back lenses the browser lists separately (iPhone: ultra wide, wide, telephoto)
  hwExposure: null, ev: 0,
  torch: false,
  photos: [],        // {id, blob, url, saved}
  gIndex: 0,
  mode: 'photo',
};

// ======================= WebGL renderer =======================
const VERT = 'attribute vec2 p;varying vec2 v;void main(){v=p*.5+.5;gl_Position=vec4(p,0.,1.);}';
const FRAG = effect => `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v;
uniform sampler2D uTex; uniform vec2 uScale, uRes; uniform float uMirror, uExp, uTime;
vec4 px(vec2 uv){ return texture2D(uTex, uv); }
void main(){
  vec2 q = v; if (uMirror > .5) q.x = 1. - q.x;
  vec2 uv = .5 + (q - .5) * uScale;
  vec4 c = texture2D(uTex, uv);
  c.rgb *= uExp;
  { ${effect} }
  gl_FragColor = vec4(clamp(c.rgb, 0., 1.), 1.);
}`;

class Renderer {
  constructor(canvas, preserve) {
    const gl = this.gl = canvas.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: preserve });
    if (!gl) throw new Error('This browser has no WebGL, which the camera needs.');
    this.canvas = canvas;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    for (const [k, val] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
                            [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]])
      gl.texParameteri(gl.TEXTURE_2D, k, val);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    try { this.setEffect(window.EFFECTS?.[window.CURRENT_EFFECT] || ''); }
    catch (e) { console.error(e); window.CURRENT_EFFECT = 'none'; this.setEffect(''); }
  }
  setEffect(src) {
    const gl = this.gl;
    const sh = (type, s) => {
      const o = gl.createShader(type); gl.shaderSource(o, s); gl.compileShader(o);
      if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o));
      return o;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG(src)));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    if (this.prog) gl.deleteProgram(this.prog);
    this.prog = p; gl.useProgram(p);
    const loc = gl.getAttribLocation(p, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {};
    for (const n of ['uTex', 'uScale', 'uRes', 'uMirror', 'uExp', 'uTime']) this.u[n] = gl.getUniformLocation(p, n);
  }
  // Draw `src` (video or bitmap, sw×sh) cropped to this canvas's aspect ratio and zoomed.
  draw(src, sw, sh, { zoom, mirror, exp }) {
    const gl = this.gl, W = this.canvas.width, H = this.canvas.height, [cx, cy] = cropFraction(sw, sh, W / H);
    gl.viewport(0, 0, W, H);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    gl.uniform1i(this.u.uTex, 0);
    gl.uniform2f(this.u.uScale, cx / zoom, cy / zoom);
    gl.uniform2f(this.u.uRes, W, H);
    gl.uniform1f(this.u.uMirror, mirror ? 1 : 0);
    gl.uniform1f(this.u.uExp, exp);
    gl.uniform1f(this.u.uTime, performance.now() / 1000);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
// Fraction of the source width/height that fills an output of aspect A (like CSS object-fit: cover).
function cropFraction(sw, sh, A) {
  const S = sw / sh;
  return S > A ? [A / S, 1] : [1, S / A];
}

const viewCanvas = $('canvas');
let view, shot;           // viewfinder renderer, photo renderer
const shotCanvas = document.createElement('canvas');

window.setEffect = name => {   // call from your own buttons later
  try {
    if (!(name in window.EFFECTS)) throw new Error('there is no effect called "' + name + '"');
    view?.setEffect(window.EFFECTS[name]);
    shot?.setEffect(window.EFFECTS[name]);
    window.CURRENT_EFFECT = name;
    return true;
  } catch (e) {
    // A typo in an effect shouldn't break the camera: say what went wrong and go back to no effect.
    console.error(e);
    showMsg('Effect "' + name + '" failed: ' + String(e.message || e).split('\n')[0], 6000);
    view?.setEffect(''); shot?.setEffect('');
    window.CURRENT_EFFECT = 'none';
    return false;
  }
};

// ======================= Frame layout (3:4 portrait, 4:3 landscape) =======================
const frame = $('frame');
function frameAspect() { return innerWidth > innerHeight ? 4 / 3 : 3 / 4; }
function layout() {
  if (recorder) return;   // the frame stays put while recording
  const stage = $('stage').getBoundingClientRect(), A = frameAspect();
  let w = stage.width, h = w / A;
  if (h > stage.height) { h = stage.height; w = h * A; }
  frame.style.width = w + 'px'; frame.style.height = h + 'px';
  const dpr = Math.min(devicePixelRatio || 1, 2), longSide = Math.max(w, h) * dpr, cap = 1600 / Math.max(longSide, 1600);
  viewCanvas.width = Math.round(w * dpr * cap); viewCanvas.height = Math.round(h * dpr * cap);
}
addEventListener('resize', layout);
screen.orientation?.addEventListener?.('change', () => setTimeout(layout, 50));

// ======================= Camera lifecycle =======================
async function startCamera() {
  stopCamera();
  // 4:3 matches the photo frame, so no resolution is thrown away by cropping.
  const size = { width: { ideal: 1920 }, height: { ideal: 1440 }, aspectRatio: { ideal: 4 / 3 } };
  const useLens = state.facing === 'environment' && state.lens;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false,
      video: useLens ? { deviceId: { exact: state.lens.id }, ...size } : { facingMode: { ideal: state.facing }, ...size } });
  } catch (e) {
    if (!useLens) throw e;
    state.lens = null;            // that lens is gone or busy: fall back to the default camera
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: state.facing }, ...size } });
  }
  state.stream = stream;
  state.track = stream.getVideoTracks()[0];
  state.track.addEventListener('ended', () => { if (!document.hidden && state.started) restart(); });
  video.srcObject = stream;
  await video.play();

  // Trust what the browser reports rather than what we asked for (laptops have no back camera).
  const settings = state.track.getSettings?.() || {};
  state.mirror = settings.facingMode ? settings.facingMode === 'user' : state.facing === 'user';

  state.imageCapture = 'ImageCapture' in window ? new ImageCapture(state.track) : null;
  const caps = state.track.getCapabilities?.() || {};
  state.hwZoom = caps.zoom ? { min: caps.zoom.min, max: caps.zoom.max } : null;
  state.minZoom = state.hwZoom && state.hwZoom.min < 1 ? state.hwZoom.min : 1;   // some Androids reach the ultra wide this way
  state.maxZoom = state.hwZoom ? Math.min(Math.max(state.hwZoom.max * 2, 4), 10) : 8;
  if (!state.lenses.length) await findLenses();
  state.hwExposure = caps.exposureCompensation ? caps.exposureCompensation : null;
  state.canFocus = !!(caps.focusMode && caps.focusMode.some(m => m === 'single-shot' || m === 'manual'));
  $('torchBtn').hidden = !caps.torch;
  setPressed('torchBtn', state.torch = false);

  $('zoomSlider').min = state.minZoom;
  $('zoomSlider').max = state.maxZoom;
  buildPresets();
  setZoom(state.zoom, false);
  setExposure(state.ev);
  startLoop();
}
function stopCamera() {
  stopLoop();
  state.stream?.getTracks().forEach(t => t.stop());
  state.stream = state.track = state.imageCapture = null;
}
let restarting = null;
function restart() {
  restarting ??= startCamera().catch(showError).finally(() => restarting = null);
  return restarting;
}
// Phones stop a page's camera when you switch apps or lock the screen: stop cleanly, then reopen.
document.addEventListener('visibilitychange', () => {
  if (!state.started) return;
  if (document.hidden) { stopRecording(); stopCamera(); }
  else if ($('gallery').hidden) restart();
});
addEventListener('pageshow', e => { if (e.persisted && state.started && $('gallery').hidden) restart(); });

// ======================= Render loop (only while the viewfinder is visible) =======================
let raf = null;
function startLoop() { if (raf == null) raf = requestAnimationFrame(tick); }
function stopLoop() { if (raf != null) cancelAnimationFrame(raf); raf = null; }
function tick() {
  raf = requestAnimationFrame(tick);
  if (!video.videoWidth || video.readyState < 2) return;
  view.draw(video, video.videoWidth, video.videoHeight, viewParams());
}
function viewParams() {
  return { zoom: digitalZoom(), mirror: state.mirror, exp: state.hwExposure ? 1 : Math.pow(2, state.ev) };
}

// ======================= Zoom =======================
// Uses the camera's own zoom when the browser allows it (sharper), and crops beyond that.
let hwZoomTimer;
function setZoom(z, showBadge = true) {
  z = Math.min(state.maxZoom, Math.max(state.minZoom, z));
  state.zoom = z;
  $('zoomSlider').value = z;
  markPresets();
  if (showBadge) flashBadge();
  if (state.hwZoom && state.track) {
    const hz = Math.min(state.hwZoom.max, Math.max(state.hwZoom.min, z));
    clearTimeout(hwZoomTimer);
    hwZoomTimer = setTimeout(() => state.track?.applyConstraints({ advanced: [{ zoom: hz }] }).catch(() => { state.hwZoom = null; }), 16);
  }
}
function hwZoomApplied() { return state.hwZoom ? Math.min(Math.max(state.zoom, state.hwZoom.min), state.hwZoom.max) : 1; }
function digitalZoom() { return Math.max(1, state.zoom / hwZoomApplied()); }

// ---------- Lenses ----------
// iPhone Safari lists each back lens by name; switching to one is a real optical change.
async function findLenses() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput' && d.label);
    const back = cams.filter(d => /back|rear|environment/i.test(d.label) && !/dual|triple/i.test(d.label));
    const kind = l => /ultra/i.test(l) ? 'ultra' : /tele/i.test(l) ? 'tele' : 'wide';
    const pick = k => back.find(d => kind(d.label) === k);
    const wide = pick('wide'), ultra = pick('ultra'), tele = pick('tele');
    if (wide && (ultra || tele))
      state.lenses = [ultra && { id: ultra.deviceId, kind: 'ultra', factor: 0.5 },
                      { id: wide.deviceId, kind: 'wide', factor: 1 },
                      tele && { id: tele.deviceId, kind: 'tele', factor: null }].filter(Boolean);
  } catch { /* no lens list: zoom still works */ }
}
const lensOf = k => state.lenses.find(l => l.kind === k);
function currentKind() { return state.facing === 'environment' && state.lens ? state.lens.kind : 'wide'; }
function useLens(kind, zoom = 1) {
  const l = lensOf(kind);
  if (currentKind() === kind || (!l && kind === 'wide')) return setZoom(zoom);
  state.lens = l; state.zoom = zoom;
  restart().then(flashBadge);
}
function zoomLabel() {
  const k = currentKind(), z = state.zoom;
  if (k === 'tele') return 'Tele ' + z.toFixed(1) + '×';
  return (k === 'ultra' ? z * 0.5 : z).toFixed(1).replace(/\.0$/, '') + '×';
}

// Preset buttons: 0.5 (if there's a way to get there), 1, 2, 3, 5, Tele (if there is one).
let presets = [];
function buildPresets() {
  const box = $('zoomPresets'); box.innerHTML = '';
  const back = state.facing === 'environment';
  presets = [];
  if (back && lensOf('ultra')) presets.push({ label: '.5', on: () => currentKind() === 'ultra' && state.zoom < 1.05, go: () => useLens('ultra') });
  else if (state.minZoom < 0.95) { const m = state.minZoom; presets.push({ label: (+m.toFixed(1)) + '', on: () => Math.abs(state.zoom - m) < 0.05, go: () => setZoom(m) }); }
  for (const z of [1, 2, 3, 5].filter(z => z <= state.maxZoom))
    presets.push({ label: z + '×', on: () => currentKind() === 'wide' && Math.abs(state.zoom - z) < 0.05, go: () => useLens('wide', z) });
  if (back && lensOf('tele')) presets.push({ label: 'T', aria: 'Telephoto lens', on: () => currentKind() === 'tele', go: () => useLens('tele') });
  for (const p of presets) {
    const b = document.createElement('button');
    b.textContent = p.label; b.setAttribute('aria-label', p.aria || `Zoom ${p.label}`);
    b.onclick = p.go; p.el = b; box.append(b);
  }
  markPresets();
}
function markPresets() { for (const p of presets) p.el.classList.toggle('on', p.on()); }
let badgeTimer;
function flashBadge() {
  const b = $('zoomBadge'); b.textContent = zoomLabel(); b.hidden = false;
  clearTimeout(badgeTimer); badgeTimer = setTimeout(() => b.hidden = true, 800);
}
$('zoomSlider').oninput = e => setZoom(+e.target.value);

// Pinch to zoom (on the frame only, so the rest of the page can still be zoomed for accessibility)
let pinch = null, pinched = false;
const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
frame.addEventListener('touchstart', e => { if (e.touches.length === 2) { pinch = { d: dist(e.touches), z: state.zoom }; pinched = true; } }, { passive: true });
frame.addEventListener('touchmove', e => { if (pinch && e.touches.length === 2) { e.preventDefault(); setZoom(pinch.z * dist(e.touches) / pinch.d); } }, { passive: false });
frame.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; if (!e.touches.length) setTimeout(() => pinched = false, 300); });
frame.addEventListener('gesturestart', e => e.preventDefault());
frame.addEventListener('wheel', e => { e.preventDefault(); setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 0.9)); }, { passive: false });

// ======================= Tap to focus =======================
let ringTimer;
frame.addEventListener('click', e => {
  if (pinched || e.target.closest('#zoomBar')) return;
  const r = frame.getBoundingClientRect();
  const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
  const ring = $('focusRing');
  ring.hidden = true; void ring.offsetWidth;
  ring.style.left = fx * 100 + '%'; ring.style.top = fy * 100 + '%'; ring.hidden = false;
  clearTimeout(ringTimer); ringTimer = setTimeout(() => ring.hidden = true, 1200);
  if (!state.track || !video.videoWidth) return;
  // Map the tap from the (cropped, zoomed, mirrored) frame back to the camera image.
  const [cx, cy] = cropFraction(video.videoWidth, video.videoHeight, frameAspect()), z = digitalZoom();
  const sx = state.mirror ? 1 - fx : fx;
  const point = { x: clamp01(0.5 + (sx - 0.5) * cx / z), y: clamp01(0.5 + (fy - 0.5) * cy / z) };
  const caps = state.track.getCapabilities?.() || {};
  const c = { pointsOfInterest: [point] };
  if (caps.focusMode?.includes('single-shot')) c.focusMode = 'single-shot';
  if (caps.exposureMode?.includes('continuous')) c.exposureMode = 'continuous';
  state.track.applyConstraints({ advanced: [c] }).catch(() => {});
});
const clamp01 = n => Math.min(1, Math.max(0, n));

// ======================= Exposure =======================
// Uses the camera's exposure compensation where available, otherwise brightens/darkens in the renderer.
function setExposure(ev) {
  state.ev = ev; $('expSlider').value = ev;
  $('expVal').textContent = (ev > 0 ? '+' : '') + ev.toFixed(1);
  if (state.hwExposure && state.track) {
    const { min, max } = state.hwExposure;
    state.track.applyConstraints({ advanced: [{ exposureCompensation: Math.min(max, Math.max(min, ev)) }] })
      .catch(() => { state.hwExposure = null; });
  }
}
$('expSlider').oninput = e => setExposure(+e.target.value);
$('expReset').onclick = () => setExposure(0);
$('expBtn').onclick = () => { const bar = $('expBar'); bar.hidden = !bar.hidden; setPressed('expBtn', !bar.hidden); };

// ======================= Capture =======================
async function grabSource() {
  // Full-resolution photo where the browser supports it (Chrome on Android); otherwise the video frame.
  if (state.imageCapture) {
    try {
      const preview = snapshot(video, video.videoWidth, video.videoHeight, 0);   // what the viewfinder showed at the tap
      const blob = await state.imageCapture.takePhoto();
      let bmp = await createImageBitmap(blob);
      const max = shot.maxSize;
      if (bmp.width > max || bmp.height > max) {
        const s = max / Math.max(bmp.width, bmp.height);
        const [w, h] = [bmp.width, bmp.height]; bmp.close();
        bmp = await createImageBitmap(blob, { resizeWidth: Math.floor(w * s), resizeHeight: Math.floor(h * s) });
      }
      // Some phones return the photo sideways. Work out the turn by comparing it with the preview.
      let deg = 0;
      if ((bmp.width > bmp.height) !== (video.videoWidth > video.videoHeight)) {
        const cw = similarity(preview, snapshot(bmp, bmp.width, bmp.height, 90));
        const ccw = similarity(preview, snapshot(bmp, bmp.width, bmp.height, -90));
        deg = cw <= ccw ? 90 : -90;
      }
      // WebGL ignores its flip setting for ImageBitmaps, so hand it a canvas.
      const c = rotate(bmp, deg); bmp.close();
      return { src: c, w: c.width, h: c.height };
    } catch (e) {
      console.warn('Full-resolution capture failed, using the video frame', e);
    }
  }
  return { src: video, w: video.videoWidth, h: video.videoHeight };
}
// Tiny greyscale thumbnail of an image, optionally turned 90° either way, for comparing.
function snapshot(src, w, h, deg) {
  const N = 32, c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.translate(N / 2, N / 2); x.rotate(deg * Math.PI / 180);
  x.drawImage(src, 0, 0, w, h, -N / 2, -N / 2, N, N);
  const d = x.getImageData(0, 0, N, N).data, g = new Float32Array(N * N);
  for (let i = 0; i < g.length; i++) g[i] = d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2];
  return g;
}
const similarity = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0);   // lower = more alike
function rotate(bmp, deg) {
  const c = document.createElement('canvas');
  [c.width, c.height] = deg ? [bmp.height, bmp.width] : [bmp.width, bmp.height];
  const x = c.getContext('2d');
  x.translate(c.width / 2, c.height / 2); x.rotate(deg * Math.PI / 180);
  x.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  return c;
}
let busy = false;
async function takePhoto() {
  if (busy || !video.videoWidth) return;
  busy = true; $('shutter').classList.add('busy');
  $('flash').classList.add('on'); setTimeout(() => $('flash').classList.remove('on'), 80);
  navigator.vibrate?.(15);
  try {
    // Freeze the settings at the moment of the tap.
    const p = { ...viewParams(), mirror: false };    // selfies are saved un-mirrored, like the built-in camera
    const { src, w, h } = await grabSource();
    const A = frameAspect(), [cx, cy] = cropFraction(w, h, A);
    // Output = the cropped region at the source's own resolution.
    let W = Math.round(w * cx / p.zoom), H = Math.round(h * cy / p.zoom);
    const m = shot.maxSize; if (W > m || H > m) { const s = m / Math.max(W, H); W = Math.round(W * s); H = Math.round(H * s); }
    shotCanvas.width = W; shotCanvas.height = H;
    shot.draw(src, w, h, p);
    const blob = await new Promise(res => shotCanvas.toBlob(res, 'image/jpeg', 0.95));
    if (src !== video) src.width = src.height = 0;   // free the big canvas now
    await addPhoto(blob);
    showToast();
  } catch (e) {
    alert('Could not take the photo: ' + e.message);
  } finally {
    busy = false; $('shutter').classList.remove('busy');
  }
}
$('shutter').onclick = () => state.mode === 'video' ? (recorder ? stopRecording() : startRecording()) : takePhoto();
// Space/Enter as a shutter on desktop, but not when a button or slider has focus.
document.addEventListener('keydown', e => {
  if (e.target.closest?.('button, input, select, textarea') || !$('gallery').hidden || !state.started) return;
  if (e.code === 'Space' || e.code === 'Enter') { e.preventDefault(); $('shutter').click(); }
});

// ======================= Photo roll (kept on the device in IndexedDB until you delete it) =======================
const db = (() => {
  let opening;
  const open = () => opening ??= new Promise((res, rej) => {
    const r = indexedDB.open('camera', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const run = async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction('photos', mode), req = fn(t.objectStore('photos'));
      t.oncomplete = () => res(req.result); t.onerror = () => rej(t.error);
    });
  };
  return { put: o => run('readwrite', s => s.put(o)), all: () => run('readonly', s => s.getAll()), del: id => run('readwrite', s => s.delete(id)) };
})();

async function loadPhotos() {
  try {
    const rows = (await db.all()).sort((a, b) => a.id - b.id);
    state.photos = rows.map(withUrls);
  } catch { state.photos = []; }
  updateThumb();
}
async function addPhoto(blob, type = 'photo', poster = null) {
  const photo = { id: Date.now(), blob, type, poster, saved: false };
  try { await db.put(photo); } catch { /* private mode: keep in memory only */ }
  state.photos.push(withUrls(photo));
  updateThumb();
}
function withUrls(r) {
  return { type: 'photo', ...r, url: URL.createObjectURL(r.blob), posterUrl: r.poster ? URL.createObjectURL(r.poster) : null };
}
const record = p => ({ id: p.id, blob: p.blob, type: p.type, poster: p.poster, saved: p.saved });
async function deletePhoto(i) {
  const [p] = state.photos.splice(i, 1);
  if (!p) return;
  URL.revokeObjectURL(p.url); if (p.posterUrl) URL.revokeObjectURL(p.posterUrl);
  db.del(p.id).catch(() => {});
  updateThumb();
}
function updateThumb() {
  const last = state.photos.at(-1), img = $('thumbImg');
  if (last) img.src = last.type === 'video' ? (last.posterUrl || '') : last.url; else img.removeAttribute('src');
  $('count').textContent = state.photos.length > 1 ? state.photos.length : '';
}

function fileName(p) {
  const d = new Date(p.id), z = n => String(n).padStart(2, '0');
  const ext = p.type === 'video' ? (p.blob.type.includes('mp4') ? 'mp4' : 'webm') : 'jpg';
  return `${p.type === 'video' ? 'VID' : 'IMG'}_${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.${ext}`;
}
// iPhone: share sheet → "Save Image(s)". Android: share sheet → Photos / Gallery. Elsewhere: download.
async function savePhotos(list) {
  if (!list.length) return;
  const files = list.map(p => new File([p.blob], fileName(p), { type: p.blob.type || 'image/jpeg' }));
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); markSaved(list); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  for (const p of list) {
    const a = document.createElement('a'); a.href = p.url; a.download = fileName(p); a.click();
  }
  markSaved(list);
}
function markSaved(list) {
  for (const p of list) { p.saved = true; db.put(record(p)).catch(() => {}); }
  if (!$('gallery').hidden) showGallery();
}

// Quick save: a button appears right after each shot.
let toastTimer;
function showToast() {
  $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 4000);
}
$('toastSave').onclick = () => { $('toast').hidden = true; savePhotos([state.photos.at(-1)].filter(Boolean)); };

// ======================= Gallery =======================
function openGallery() {
  if (!state.photos.length) return;
  state.gIndex = state.photos.length - 1;
  $('gallery').hidden = false;
  stopLoop();                       // nothing to draw while the gallery covers the viewfinder
  showGallery();
}
function closeGallery() {
  $('gVid').pause();
  $('gallery').hidden = true;
  if (state.started) { if (state.stream) startLoop(); else restart(); }
}
function showGallery() {
  const n = state.photos.length;
  if (!n) return closeGallery();
  state.gIndex = Math.min(state.gIndex, n - 1);
  const p = state.photos[state.gIndex], isVid = p.type === 'video', vid = $('gVid');
  vid.pause();
  $('gImg').hidden = isVid; vid.hidden = !isVid;
  if (isVid) { if (vid.dataset.id != p.id) { vid.src = p.url; vid.poster = p.posterUrl || ''; vid.dataset.id = p.id; } }
  else $('gImg').src = p.url;
  $('savePhoto').textContent = isVid ? 'Save video' : 'Save to Photos';
  $('tip').hidden = !needsHomeScreenTip();
  $('gCount').textContent = `${state.gIndex + 1} of ${n}${p.saved ? ' · saved' : ''}`;
  $('gPrev').hidden = state.gIndex === 0;
  $('gNext').hidden = state.gIndex === n - 1;
  const unsaved = state.photos.filter(x => !x.saved).length;
  $('saveAll').textContent = unsaved ? `Save ${unsaved} unsaved` : 'Save all';
}
$('thumb').onclick = openGallery;
$('closeGallery').onclick = closeGallery;
$('gPrev').onclick = () => { state.gIndex--; showGallery(); };
$('gNext').onclick = () => { state.gIndex++; showGallery(); };
$('savePhoto').onclick = () => savePhotos([state.photos[state.gIndex]]);
$('saveAll').onclick = () => { const u = state.photos.filter(x => !x.saved); savePhotos(u.length ? u : state.photos); };
$('deletePhoto').onclick = () => { if (confirm('Delete this from the camera roll here? Copies already saved to Photos stay.')) { deletePhoto(state.gIndex); showGallery(); } };
// Swipe between photos
let sx0 = null;
$('gView').addEventListener('touchstart', e => { sx0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
$('gView').addEventListener('touchend', e => {
  if (sx0 == null) return;
  const dx = e.changedTouches[0].clientX - sx0; sx0 = null;
  if (Math.abs(dx) < 50) return;
  const ni = state.gIndex + (dx < 0 ? 1 : -1);
  if (ni >= 0 && ni < state.photos.length) { state.gIndex = ni; showGallery(); }
});

// ======================= Other controls =======================
function setPressed(id, on) { $(id).setAttribute('aria-pressed', String(!!on)); }
$('flipBtn').onclick = () => { if (recorder) return; state.facing = state.facing === 'user' ? 'environment' : 'user'; state.zoom = 1; restart(); };
$('torchBtn').onclick = async () => {
  state.torch = !state.torch;
  try { await state.track.applyConstraints({ advanced: [{ torch: state.torch }] }); } catch { state.torch = false; }
  setPressed('torchBtn', state.torch);
};
$('gridBtn').onclick = () => { const g = $('grid'); g.hidden = !g.hidden; setPressed('gridBtn', !g.hidden); };

function showError(e) {
  $('err').textContent = e?.name === 'NotAllowedError'
    ? 'Camera permission was denied. Allow it in your browser settings and try again.'
    : (e?.message || String(e));
  if (!document.body.contains($('startScreen'))) alert($('err').textContent);
}

let starting = false;
$('startBtn').onclick = async () => {
  if (starting || state.started) return;
  starting = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser has no camera access. Open the page over HTTPS in Safari or Chrome.');
    view ??= new Renderer(viewCanvas, false);
    shot ??= new Renderer(shotCanvas, true);
    layout();
    await startCamera();
    state.started = true;
    $('startScreen').remove();
    navigator.storage?.persist?.();
  } catch (e) { showError(e); }
  finally { starting = false; }
};
loadPhotos();
layout();
// If camera access was already allowed, skip the "Open camera" button.
navigator.permissions?.query({ name: 'camera' })
  .then(p => { if (p.state === 'granted' && !state.started) $('startBtn').click(); })
  .catch(() => {});

// ======================= Messages =======================
let msgTimer;
function showMsg(text, ms = 3000) {
  const m = $('msg'); m.textContent = text; m.hidden = false;
  clearTimeout(msgTimer); msgTimer = setTimeout(() => m.hidden = true, ms);
}
// Safari (not the Home Screen app) can clear site storage after ~7 days without a visit.
function needsHomeScreenTip() {
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
  return ios && !standalone && state.photos.some(p => !p.saved);
}

// ======================= Modes & video =======================
function setMode(m) {
  if (recorder) return;
  state.mode = m;
  document.body.classList.toggle('video', m === 'video');
  $('modePhoto').setAttribute('aria-selected', m === 'photo');
  $('modeVideo').setAttribute('aria-selected', m === 'video');
  $('shutter').setAttribute('aria-label', m === 'video' ? 'Start recording' : 'Take photo');
}
$('modePhoto').onclick = () => setMode('photo');
$('modeVideo').onclick = () => setMode('video');
// Swipe left/right on the frame to change mode, like the built-in camera.
{
  let x0 = null;
  frame.addEventListener('touchstart', e => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  frame.addEventListener('touchend', e => {
    if (x0 == null || pinched) return;
    const dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (Math.abs(dx) > 60) setMode(dx < 0 ? 'video' : 'photo');
  });
}

function pickMime() {
  const types = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return types.find(t => window.MediaRecorder?.isTypeSupported?.(t)) || '';
}
async function startRecording() {
  if (recorder || !video.videoWidth) return;
  if (!window.MediaRecorder || !viewCanvas.captureStream) return showMsg('This browser cannot record video.');
  // Record at the camera's resolution (cropped to the frame), not the screen's.
  const [cx, cy] = cropFraction(video.videoWidth, video.videoHeight, frameAspect());
  let W = video.videoWidth * cx, H = video.videoHeight * cy;
  const s = Math.min(1, 1440 / Math.max(W, H));
  W = Math.round(W * s / 2) * 2; H = Math.round(H * s / 2) * 2;     // even sizes keep encoders happy
  // Poster frame for the gallery thumbnail.
  shotCanvas.width = W; shotCanvas.height = H;
  shot.draw(video, video.videoWidth, video.videoHeight, { ...viewParams(), mirror: false });
  const poster = await new Promise(r => shotCanvas.toBlob(r, 'image/jpeg', 0.8));

  const out = viewCanvas.captureStream(30);
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
    mic.getAudioTracks().forEach(t => out.addTrack(t));
  } catch { showMsg('Recording without sound: the microphone is not allowed.'); }

  const mimeType = pickMime();
  let rec;
  try { rec = new MediaRecorder(out, { ...(mimeType && { mimeType }), videoBitsPerSecond: 8_000_000 }); }
  catch (e) { mic?.getTracks().forEach(t => t.stop()); mic = null; return showMsg('Could not start recording: ' + e.message); }
  const chunks = [];
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    out.getTracks().forEach(t => { if (t.kind === 'video') t.stop(); });
    mic?.getTracks().forEach(t => t.stop()); mic = null;
    const blob = new Blob(chunks, { type: rec.mimeType || mimeType || 'video/webm' });
    if (blob.size) { await addPhoto(blob, 'video', poster); showToast(); }
  };
  recorder = rec;
  viewCanvas.width = W; viewCanvas.height = H;
  rec.start(1000);
  document.body.classList.add('recording');
  $('modes').setAttribute('aria-disabled', 'true');
  $('shutter').setAttribute('aria-label', 'Stop recording');
  const t0 = Date.now(), rt = $('recTime'); rt.hidden = false;
  const show = () => { const t = (Date.now() - t0) / 1000 | 0; rt.textContent = '● ' + String(t / 60 | 0).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };
  show(); recTick = setInterval(show, 500);
}
function stopRecording() {
  if (!recorder) return;
  const r = recorder; recorder = null;
  if (r.state !== 'inactive') r.stop();
  clearInterval(recTick); $('recTime').hidden = true;
  document.body.classList.remove('recording');
  $('modes').removeAttribute('aria-disabled');
  $('shutter').setAttribute('aria-label', 'Start recording');
  layout();
}
