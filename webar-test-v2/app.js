// Ultra-Mag pallet: WebAR world-tracking test v2
// v2 changes vs v1: lighter model, jitter-only pose smoothing (no lag when moving), scan-then-place flow with a floor reticle.
import * as THREE from 'three'
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js'

window.THREE = THREE

const MODEL_URL = 'pallet.glb'
const status = (t) => { const el = document.getElementById('status'); if (el) el.textContent = t }

// ---------- One Euro filter: steady when still, responsive when moving ----------
class OneEuro {
  constructor(minCutoff = 1.0, beta = 0.4, dCutoff = 1.0) { Object.assign(this, {minCutoff, beta, dCutoff}); this.x = null; this.dx = 0 }
  static alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt) }
  filter(v, dt) {
    if (this.x === null) { this.x = v; return v }
    const dv = (v - this.x) / dt
    this.dx += OneEuro.alpha(this.dCutoff, dt) * (dv - this.dx)
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx)
    this.x += OneEuro.alpha(cutoff, dt) * (v - this.x)
    return this.x
  }
}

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
  let ready = false, placed = false, normalSince = 0, startedAt = 0
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), hit = new THREE.Vector3()
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
  // smoothing state
  const smoothQ = new THREE.Quaternion(), smoothP = new THREE.Vector3(); let haveQ = false

  const floorPoint = (cx, cy) => {
    ndc.set((cx / window.innerWidth) * 2 - 1, -(cy / window.innerHeight) * 2 + 1)
    ray.setFromCamera(ndc, camera)
    return ray.ray.intersectPlane(ground, hit) ? hit.clone() : null
  }
  const centerFloor = () => floorPoint(window.innerWidth / 2, window.innerHeight * 0.62)
  const near = (p) => p && Math.hypot(p.x - camera.position.x, p.z - camera.position.z) < 12

  const place = (p) => {
    root.position.set(p.x, 0, p.z)
    const dx = camera.position.x - p.x, dz = camera.position.z - p.z
    root.rotation.y = Math.atan2(dx, dz) - 0.7
    root.visible = true; reticle.visible = false; placed = true
    status('Drag the pallet to move it · Twist with two fingers to rotate')
    if (navigator.vibrate) navigator.vibrate(15)
  }

  return {
    name: 'ultramag-pallet-v2',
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
      status('Loading pallet…')
      new GLTFLoader().load(MODEL_URL, (gltf) => { root.add(gltf.scene); ready = true },
        (e) => { if (e.total) status(`Loading pallet… ${Math.round(100 * e.loaded / e.total)}%`) },
        () => status('Could not load the pallet model.'))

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
            else if (placed) { const p = floorPoint(t.clientX, t.clientY); if (near(p)) root.position.set(p.x, 0, p.z) }
          }
        }
        tapStart = null
      })
    },

    // Runs after XR8.Threejs has written this frame's camera pose.
    // Jitter-only smoothing: tiny frame-to-frame changes (tracking noise while holding still) are damped;
    // anything bigger than noise passes straight through, so the pallet never lags behind the camera feed.
    onUpdate: () => {
      if (!camera) return
      const now = performance.now()
      const ramp = (v, lo, hi) => { const t = Math.min(Math.max((v - lo) / (hi - lo), 0), 1); return t * t * (3 - 2 * t) }
      if (!haveQ) { smoothQ.copy(camera.quaternion); smoothP.copy(camera.position); haveQ = true }
      else {
        // rotation: noise is well under ~0.15 deg/frame; real movement is more than ~0.3 deg/frame
        const ang = smoothQ.angleTo(camera.quaternion)
        smoothQ.slerp(camera.quaternion, 0.35 + 0.65 * ramp(ang, 0.0012, 0.0055))
        // position: noise is a millimetre or two; real movement is more
        const d = smoothP.distanceTo(camera.position)
        smoothP.lerp(camera.position, 0.35 + 0.65 * ramp(d, 0.0008, 0.005))
        camera.quaternion.copy(smoothQ); camera.position.copy(smoothP)
      }

      // ---------- scan-then-place flow ----------
      if (placed || !ready) return
      const stable = normalSince && now - normalSince > 1200
      const fallback = now - startedAt > 6000          // some devices never report status; don't get stuck
      if (!stable && !fallback) { status('Move your phone slowly to scan the floor…'); reticle.visible = false; return }
      const p = centerFloor()
      if (near(p)) {
        reticle.position.set(p.x, 0.005, p.z); reticle.visible = true
        const s = 1 + 0.04 * Math.sin(now / 250); reticle.scale.set(s, 1, s)
        status('Tap to place the pallet')
      } else { reticle.visible = false; status('Point the camera at the floor') }
    },
  }
}

const onxrloaded = () => {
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
