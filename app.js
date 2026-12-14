// Simple mobile camera. Every frame is drawn to a canvas, so effects can be
// added later in applyEffects() and they will appear in the viewfinder and in photos.
const $ = id => document.getElementById(id);
const video = $('video'), canvas = $('canvas'), ctx = canvas.getContext('2d');

const state = {
  facing: 'environment',
  stream: null,
  track: null,
  zoom: 1,          // what the user asked for
  hwZoom: null,     // {min,max} when the camera supports real optical/sensor zoom (mostly Android)
  maxZoom: 8,
  torch: false,
  lastPhoto: null,  // Blob
};

// ---------- Effects hook (add your effects here later) ----------
function applyEffects(ctx, w, h) {
  // Example: ctx.filter = 'grayscale(1)' before drawing, or read/write pixels here.
}

// ---------- Camera ----------
async function startCamera() {
  state.stream?.getTracks().forEach(t => t.stop());
  state.stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: state.facing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
  video.srcObject = state.stream;
  await video.play();
  state.track = state.stream.getVideoTracks()[0];

  const caps = state.track.getCapabilities?.() || {};
  state.hwZoom = caps.zoom ? { min: caps.zoom.min, max: caps.zoom.max } : null;
  state.maxZoom = state.hwZoom ? Math.min(Math.max(state.hwZoom.max, 2), 10) : 8;
  $('torchBtn').hidden = !caps.torch;
  state.torch = false; $('torchBtn').classList.remove('active');

  $('zoomSlider').max = state.maxZoom;
  buildPresets();
  setZoom(1, false);
}

// ---------- Zoom ----------
// Uses the camera's own zoom when available (sharper), otherwise digital zoom by cropping.
let hwZoomPending = null;
function setZoom(z, showBadge = true) {
  z = Math.min(state.maxZoom, Math.max(1, z));
  state.zoom = z;
  $('zoomSlider').value = z;
  document.querySelectorAll('#zoomPresets button').forEach(b =>
    b.classList.toggle('on', Math.abs(+b.dataset.z - z) < 0.05));
  if (showBadge) flashBadge(z);

  if (state.hwZoom) {
    const hz = Math.min(state.hwZoom.max, Math.max(state.hwZoom.min, z));
    clearTimeout(hwZoomPending);
    hwZoomPending = setTimeout(() =>
      state.track.applyConstraints({ advanced: [{ zoom: hz }] }).catch(() => { state.hwZoom = null; }), 16);
  }
}
function digitalZoom() {
  if (!state.hwZoom) return state.zoom;
  return Math.max(1, state.zoom / Math.min(state.zoom, state.hwZoom.max)); // beyond the hardware max
}
function buildPresets() {
  const box = $('zoomPresets'); box.innerHTML = '';
  [1, 2, 3, 5].filter(z => z <= state.maxZoom).forEach(z => {
    const b = document.createElement('button');
    b.dataset.z = z; b.textContent = z + '×';
    b.onclick = () => setZoom(z);
    box.append(b);
  });
}
let badgeTimer;
function flashBadge(z) {
  const b = $('zoomBadge'); b.textContent = z.toFixed(1) + '×'; b.hidden = false;
  clearTimeout(badgeTimer); badgeTimer = setTimeout(() => b.hidden = true, 800);
}
$('zoomSlider').oninput = e => setZoom(+e.target.value);

// Pinch to zoom
let pinch = null;
const vf = $('viewfinder');
const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
vf.addEventListener('touchstart', e => { if (e.touches.length === 2) pinch = { d: dist(e.touches), z: state.zoom }; }, { passive: true });
vf.addEventListener('touchmove', e => { if (pinch && e.touches.length === 2) setZoom(pinch.z * dist(e.touches) / pinch.d); }, { passive: true });
vf.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; });
// Desktop: scroll wheel zoom
vf.addEventListener('wheel', e => setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 0.9)), { passive: true });
// Safari pinch gesture events (stop page zoom)
document.addEventListener('gesturestart', e => e.preventDefault());

// ---------- Render loop ----------
function drawFrame(target, tctx) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const z = digitalZoom();
  const sw = vw / z, sh = vh / z, sx = (vw - sw) / 2, sy = (vh - sh) / 2;
  tctx.save();
  if (state.facing === 'user') { tctx.translate(target.width, 0); tctx.scale(-1, 1); } // selfie mirror
  tctx.drawImage(video, sx, sy, sw, sh, 0, 0, target.width, target.height);
  tctx.restore();
  applyEffects(tctx, target.width, target.height);
}
function loop() {
  if (video.videoWidth) {
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    }
    drawFrame(canvas, ctx);
  }
  requestAnimationFrame(loop);
}

// ---------- Capture & save ----------
$('shutter').onclick = () => {
  $('flash').classList.add('on');
  setTimeout(() => $('flash').classList.remove('on'), 60);
  navigator.vibrate?.(20);
  canvas.toBlob(blob => {
    state.lastPhoto = blob;
    const url = URL.createObjectURL(blob);
    $('thumbImg').src = url; $('thumbImg').style.display = 'block';
  }, 'image/jpeg', 0.95);
};
$('thumb').onclick = () => {
  if (!state.lastPhoto) return;
  $('previewImg').src = $('thumbImg').src;
  $('preview').hidden = false;
};
$('closePreview').onclick = () => $('preview').hidden = true;
$('savePhoto').onclick = async () => {
  const blob = state.lastPhoto; if (!blob) return;
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const name = `IMG_${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.jpg`;
  const file = new File([blob], name, { type: 'image/jpeg' });
  // iPhone: share sheet → "Save Image". Android: share sheet → Photos / Gallery.
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
};

// ---------- Other controls ----------
$('flipBtn').onclick = async () => {
  state.facing = state.facing === 'user' ? 'environment' : 'user';
  try { await startCamera(); } catch (e) { alert(e.message); }
};
$('torchBtn').onclick = async () => {
  state.torch = !state.torch;
  try { await state.track.applyConstraints({ advanced: [{ torch: state.torch }] }); }
  catch { state.torch = false; }
  $('torchBtn').classList.toggle('active', state.torch);
};
$('gridBtn').onclick = () => {
  $('grid').hidden = !$('grid').hidden;
  $('gridBtn').classList.toggle('active', !$('grid').hidden);
};
// Volume keys can't be read by web pages; space/enter works on desktop.
document.addEventListener('keydown', e => { if (e.code === 'Space' || e.code === 'Enter') $('shutter').click(); });

$('startBtn').onclick = async () => {
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser has no camera access. Open the page over HTTPS in Safari or Chrome.');
    await startCamera();
    $('startScreen').remove();
    loop();
  } catch (e) {
    $('err').textContent = e.name === 'NotAllowedError'
      ? 'Camera permission was denied. Allow it in your browser settings and try again.'
      : e.message;
  }
};
