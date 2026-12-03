// Ultra-Mag pallet: WebAR world-tracking test v2
// v2 changes vs v1: lighter model and a scan-then-place flow with a floor reticle. Tracking is unfiltered, same as v1.
import * as THREE from 'three'
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js'

window.THREE = THREE

const MODEL_URL = 'pallet.glb'
const MODEL_BYTES = 7812260          // uncompressed size (GitHub serves it gzipped, so Content-Length can't be trusted)

// ---------- staged loading panel ----------
const Loader = (() => {
  const W = {engine: 0.35, camera: 0.10, model: 0.45, tracking: 0.10}
  const prog = {engine: 0, camera: 0, model: 0, tracking: 0}
  const el = (k) => document.querySelector(`#lsteps li[data-k="${k}"]`)
  let hidden = false, engineTimer = null
  const render = () => {
    const total = Object.keys(W).reduce((a, k) => a + W[k] * prog[k], 0)
    const pct = Math.round(100 * total)
    const f = document.getElementById('lfill'), t = document.getElementById('lpct')
    if (f) f.style.width = pct + '%'
    if (t) t.textContent = pct + '%'
  }
  const set = (k, state, frac, note) => {
    const li = el(k); if (!li) return
    li.classList.remove('active', 'done', 'fail'); if (state) li.classList.add(state)
    if (frac !== undefined) prog[k] = Math.max(prog[k], Math.min(frac, 1))
    if (state === 'done') prog[k] = 1
    if (note !== undefined) li.querySelector('span').textContent = note
    render()
  }
  const title = (t) => { const e = document.getElementById('ltitle'); if (e) e.textContent = t }
  const hide = () => { if (hidden) return; hidden = true; const l = document.getElementById('loader'); if (l) { l.classList.add('hide'); setTimeout(() => l.remove(), 600) } }
  // The engine download has no byte progress we can read, so ease towards 90% until it reports ready.
  const engineStart = () => {
    set('engine', 'active', 0.05)
    const t0 = performance.now()
    engineTimer = setInterval(() => { prog.engine = Math.min(0.9, 1 - Math.exp(-(performance.now() - t0) / 2500)); render() }, 150)
  }
  const engineDone = () => { clearInterval(engineTimer); set('engine', 'done', 1, '') }
  return {set, title, hide, engineStart, engineDone}
})()
if (!navigator.maxTouchPoints) Loader.hide()   // desktop shows 8th Wall's "open on your phone" page instead
Loader.engineStart()

// Start downloading the model straight away, in parallel with the AR engine and camera start-up.
const modelBuffer = (async () => {
  Loader.set('model', 'active', 0, '0%')
  const res = await fetch(MODEL_URL)
  if (!res.ok || !res.body) { const b = await res.arrayBuffer(); Loader.set('model', 'done', 1, ''); return b }
  const reader = res.body.getReader(), chunks = []; let got = 0
  for (;;) {
    const {done, value} = await reader.read(); if (done) break
    chunks.push(value); got += value.length
    const f = Math.min(got / MODEL_BYTES, 1)
    Loader.set('model', 'active', f, `${(got / 1048576).toFixed(1)} / ${(MODEL_BYTES / 1048576).toFixed(1)} MB`)
  }
  const buf = new Uint8Array(got); let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length }
  Loader.set('model', 'done', 1, '')
  return buf.buffer
})().catch((e) => { Loader.set('model', 'fail', 0, 'Failed'); throw e })
const status = (t) => { const el = document.getElementById('status'); if (el) el.textContent = t }

const makeShadow = () => {
  const c = document.createElement('canvas'); c.width = c.height = 256
  const g = c.getContext('2d'), grd = g.createRadialGradient(128, 128, 30, 128, 128, 128)
  grd.addColorStop(0, 'rgba(0,0,0,0.55)'); grd.addColorStop(0.6, 'rgba(0,0,0,0.25)'); grd.addColorStop(1, 'rgba(0,0,0,0)')
  g.fillStyle = grd; g.fillRect(0, 0, 256, 256)
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 1.65),
    new THREE.MeshBasicMaterial({map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false}))
  m.rotation.x = -Math.PI / 2; m.position.y = 0.003; m.renderOrder = -1
  return m
}

// Floor reticle: a ring the size of the pallet footprint so you can see where it will land
const makeReticle = () => {
  const g = new THREE.Group()
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.62, 0.68, 64),
    new THREE.MeshBasicMaterial({color: 0x8dd8fb, transparent: true, opacity: 0.9, depthWrite: false}))
  ring.rotation.x = -Math.PI / 2
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.05, 32),
    new THREE.MeshBasicMaterial({color: 0xffffff, transparent: true, opacity: 0.95, depthWrite: false}))
  dot.rotation.x = -Math.PI / 2
  g.add(ring, dot); g.position.y = 0.005; g.visible = false
  return g
}

const palletModule = () => {
  let scene, camera, root, reticle, canvasEl
  let ready = false, placed = false, normalSince = 0, startedAt = 0, trackingReady = false
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), hit = new THREE.Vector3()
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
  // ---------- real floor height from 8th Wall hit tests ----------
  // The engine's assumed floor (y = 0) can sit above the real floor on some phones, so we measure it.
  let floorY = 0, floorKnown = false, lastSample = 0
  const samples = []
  const sampleFloor = () => {
    let hits = []
    try { hits = XR8.XrController.hitTest(0.5, 0.62, ['DETECTED_SURFACE', 'FEATURE_POINT', 'ESTIMATED_SURFACE']) || [] } catch (e) { return }
    const below = (h) => h.position.y < camera.position.y - 0.5        // ignore table tops, shelves etc.
    const pick = hits.find((h) => h.type === 'DETECTED_SURFACE' && below(h)) ||
                 hits.find((h) => h.type === 'FEATURE_POINT' && below(h)) ||
                 hits.find((h) => h.type === 'ESTIMATED_SURFACE')
    if (!pick) return
    samples.push(pick.position.y); if (samples.length > 25) samples.shift()
    const sorted = [...samples].sort((a, b) => a - b)
    floorY = sorted[Math.floor(sorted.length / 2)]                      // median: robust to stray points
    floorKnown = samples.length >= 3
    ground.constant = -floorY                                            // plane y = floorY
  }
  // smoothing state

  const floorPoint = (cx, cy) => {
    ndc.set((cx / window.innerWidth) * 2 - 1, -(cy / window.innerHeight) * 2 + 1)
    ray.setFromCamera(ndc, camera)
    return ray.ray.intersectPlane(ground, hit) ? hit.clone() : null
  }
  const centerFloor = () => floorPoint(window.innerWidth / 2, window.innerHeight * 0.62)
  const near = (p) => p && Math.hypot(p.x - camera.position.x, p.z - camera.position.z) < 12

  const place = (p) => {
    root.position.set(p.x, floorY, p.z)
    const dx = camera.position.x - p.x, dz = camera.position.z - p.z
    root.rotation.y = Math.atan2(dx, dz) - 0.7
    root.visible = true; reticle.visible = false; placed = true
    status('Drag the pallet to move it · Twist with two fingers to rotate')
    if (navigator.vibrate) navigator.vibrate(15)
  }

  return {
    name: 'ultramag-pallet-v2',
    onCameraStatusChange: ({status: st}) => {
      if (st === 'requesting') Loader.set('camera', 'active', 0.3, 'Allow access')
      else if (st === 'hasStream' || st === 'hasVideo') Loader.set('camera', 'done', 1, '')
      else if (st === 'failed') { Loader.set('camera', 'fail', 0, 'Blocked'); Loader.title('Camera access needed') }
    },
    listeners: [{
      event: 'reality.trackingstatus',
      process: ({detail}) => {
        if (detail && detail.status === 'NORMAL') { if (!normalSince) normalSince = performance.now() }
        else normalSince = 0
      },
    }],
    onStart: ({canvas}) => {
      canvasEl = canvas
      const xr = XR8.Threejs.xrScene(); scene = xr.scene; camera = xr.camera
      xr.renderer.outputColorSpace = THREE.SRGBColorSpace
      scene.add(new THREE.AmbientLight(0xffffff, 1))
      camera.position.set(0, 1.5, 0)
      XR8.XrController.updateCameraProjectionMatrix({origin: camera.position, facing: camera.quaternion})
      root = new THREE.Group(); root.visible = false; scene.add(root); root.add(makeShadow())
      reticle = makeReticle(); scene.add(reticle)
      startedAt = performance.now()
      Loader.set('camera', 'done', 1, '')
      Loader.set('tracking', 'active', 0.1, '')
      status('Loading pallet…')
      modelBuffer.then((buf) => new GLTFLoader().parse(buf, '', (gltf) => {
        root.add(gltf.scene); ready = true; Loader.set('model', 'done', 1, '')
      }, () => { Loader.set('model', 'fail', 0, 'Failed'); status('Could not load the pallet model.') }))
        .catch(() => status('Could not load the pallet model.'))

      // ---------- gestures ----------
      const box = new THREE.Box3()
      const onPallet = (cx, cy) => {
        if (!placed) return false
        ndc.set((cx / window.innerWidth) * 2 - 1, -(cy / window.innerHeight) * 2 + 1)
        ray.setFromCamera(ndc, camera)
        return ray.ray.intersectsBox(box.setFromObject(root).expandByScalar(0.15))
      }
      let tapStart = null, twist = null, drag = null
      canvas.addEventListener('touchstart', (e) => {
        if (e.touches.length === 1) {
          const t = e.touches[0]; tapStart = {x: t.clientX, y: t.clientY, time: performance.now()}
          if (onPallet(t.clientX, t.clientY)) { const p = floorPoint(t.clientX, t.clientY); if (p) drag = {dx: root.position.x - p.x, dz: root.position.z - p.z} }
        } else if (e.touches.length === 2 && placed) {
          const [a, b] = e.touches
          twist = {angle: Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX), start: root.rotation.y}
          drag = null; tapStart = null
        }
      }, {passive: true})
      canvas.addEventListener('touchmove', (e) => {
        e.preventDefault()
        if (twist && e.touches.length === 2) {
          const [a, b] = e.touches
          root.rotation.y = twist.start - (Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX) - twist.angle)
        } else if (drag && e.touches.length === 1) {
          const t = e.touches[0], p = floorPoint(t.clientX, t.clientY)
          if (near(p)) { root.position.x = p.x + drag.dx; root.position.z = p.z + drag.dz }
        }
      }, {passive: false})
      canvas.addEventListener('touchend', (e) => {
        if (e.touches.length < 2) twist = null
        if (e.touches.length) return
        const wasDrag = !!drag; drag = null
        if (tapStart && !wasDrag) {
          const t = e.changedTouches[0]
          if (Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y) < 12 && performance.now() - tapStart.time < 400) {
            if (!placed && reticle.visible) place(reticle.position)
            else if (placed) { const p = floorPoint(t.clientX, t.clientY); if (near(p)) root.position.set(p.x, floorY, p.z) }
          }
        }
        tapStart = null
      })
    },

    // Camera pose comes straight from the 8th Wall engine (no smoothing), as in v1.
    onUpdate: () => {
      if (!camera) return
      const now = performance.now()

      // ---------- scan-then-place flow ----------
      // keep measuring the real floor (about 6x a second) and settle the pallet onto it
      if (now - lastSample > 160) { lastSample = now; sampleFloor() }
      if (placed) {
        const dy = floorY - root.position.y
        if (Math.abs(dy) > 0.015) root.position.y += dy * 0.12
        return
      }
      if (!ready) return
      const stable = normalSince && now - normalSince > 1200 && floorKnown
      const fallback = now - startedAt > 6000          // some devices never report status; don't get stuck
      if (!stable && !fallback) {
        status('Move your phone slowly to scan the floor…'); reticle.visible = false
        Loader.set('tracking', 'active', normalSince ? 0.6 : 0.3, ''); return
      }
      const p = centerFloor()
      if (near(p)) {
        reticle.position.set(p.x, floorY + 0.005, p.z); reticle.visible = true
        if (!trackingReady) { trackingReady = true; Loader.set('tracking', 'done', 1, ''); Loader.title('Ready'); setTimeout(Loader.hide, 900) }
        const s = 1 + 0.04 * Math.sin(now / 250); reticle.scale.set(s, 1, s)
        status('Tap to place the pallet')
      } else { reticle.visible = false; status('Point the camera at the floor') }
    },
  }
}

const onxrloaded = () => {
  Loader.engineDone()
  Loader.set('camera', 'active', 0.1, '')
  XR8.XrController.configure({scale: 'absolute'})
  XR8.addCameraPipelineModules([
    XR8.GlTextureRenderer.pipelineModule(),
    XR8.Threejs.pipelineModule(),
    XR8.XrController.pipelineModule(),
    LandingPage.pipelineModule(),
    XRExtras.FullWindowCanvas.pipelineModule(),
    XRExtras.Loading.pipelineModule(),
    XRExtras.RuntimeError.pipelineModule(),
    palletModule(),
  ])
  XR8.run({canvas: document.getElementById('camerafeed')})
}
window.XR8 ? onxrloaded() : window.addEventListener('xrloaded', onxrloaded)
