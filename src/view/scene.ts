// The 3D preview: blocks, the viewing spot, and camera modes (orbit, the spot itself, free fly).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { feetInBlock, makeCamera, pointAt, SCREEN_ASPECT, type Cam, type ViewInput } from '../core/camera.ts';

export type CamMode = 'orbit' | 'spot' | 'fly';

const VERT = /* glsl */ `
attribute vec3 aOffset;
attribute float aBlock;
// build animation (block displays): start pose per block, eased to identity like Minecraft's interpolation
attribute vec3 aT0;
attribute float aK0;
attribute vec4 aQ0;
attribute float aDelay;
uniform float uAnimOn;
uniform float uAnimT;
uniform float uAnimDur;
uniform sampler2D uPal;
uniform sampler2D uLayer;
uniform float uPalW;
uniform float uGround;
vec3 qrot(vec4 q, vec3 v) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
varying vec3 vColor;
varying float vShade;
varying vec2 vUv;
varying float vLayer;
varying float vDist;
void main() {
  vec3 n = normal;
  float face; float shade;
  if (n.y > 0.5) { face = 0.0; shade = 1.0; }
  else if (n.y < -0.5) { face = 1.0; shade = 0.5; }
  else if (n.z < -0.5) { face = 2.0; shade = 0.8; }
  else if (n.z > 0.5) { face = 3.0; shade = 0.8; }
  else if (n.x > 0.5) { face = 4.0; shade = 0.6; }
  else { face = 5.0; shade = 0.6; }
  // sunk into the ground: the terrain hides everything but a top level with it
  if (aOffset.y + 1.0 <= uGround + 0.001 && (face != 0.0 || aOffset.y + 1.0 < uGround - 0.001)) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 pc = vec2((aBlock + 0.5) / uPalW, (face + 0.5) / 6.0);
  vColor = texture2D(uPal, pc).rgb;
  vLayer = texture2D(uLayer, pc).r;
  vShade = shade;
  vUv = uv;
  vec3 local = position;
  if (uAnimOn > 0.5) {
    float s = clamp((uAnimT - aDelay) / uAnimDur, 0.0, 1.0);
    // slerp from the start rotation to identity, the short way round (as JOML does)
    vec4 q = aQ0.w < 0.0 ? -aQ0 : aQ0;
    float th = acos(clamp(q.w, -1.0, 1.0));
    vec4 qs = th < 1e-4 ? vec4(0.0, 0.0, 0.0, 1.0) : (sin((1.0 - s) * th) * q + sin(s * th) * vec4(0.0, 0.0, 0.0, 1.0)) / sin(th);
    local = mix(aT0, vec3(0.0), s) + qrot(qs, mix(aK0, 1.0, s) * position);
  }
  vec4 mv = modelViewMatrix * vec4(local + aOffset, 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const FRAG = /* glsl */ `
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray uTex;
uniform float uTextured;
uniform vec3 uFog;
uniform float uFogFar;
varying vec3 vColor;
varying float vShade;
varying vec2 vUv;
varying float vLayer;
varying float vDist;
void main() {
  vec3 c = vColor;
  if (uTextured > 0.5 && vLayer >= 0.0) c = texture(uTex, vec3(vUv, vLayer)).rgb;
  c *= vShade;
  float f = clamp((vDist - uFogFar * 0.55) / (uFogFar * 0.45), 0.0, 0.85);
  gl_FragColor = vec4(mix(c, uFog, f), 1.0);
}`;

export interface BuildData {
  count: number;
  pos: Int32Array;
  block: Uint16Array;
  colors: number[][][]; // per palette entry, per face rgb 0..255
  layers?: number[][]; // per palette entry, per face texture layer (or -1)
}

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(60, 1, 0.05, 5000);
  readonly controls: OrbitControls;
  mode: CamMode = 'orbit';
  onModeChange: (m: CamMode) => void = () => {};
  /** Sideways offset from the spot, in blocks (to show the illusion breaking). */
  stepAside = 0;
  sway = false;

  private mesh?: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private palTex = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  private layerTex = new THREE.DataTexture(new Float32Array(1), 1, 1, THREE.RedFormat, THREE.FloatType);
  private texArray: THREE.DataArrayTexture | null = null;
  private spot = new THREE.Group();
  private grid = new THREE.Group();
  private imagePlane?: THREE.Mesh;
  private cam?: Cam;
  private view?: ViewInput;
  private center = new THREE.Vector3();
  private radius = 40;
  private anim: { t0: number; dur: number; p0: THREE.Vector3; p1: THREE.Vector3; q0: THREE.Quaternion; q1: THREE.Quaternion; f0: number; f1: number; done: () => void } | null = null;
  private keys = new Set<string>();
  private look = { yaw: 0, pitch: 0, drag: false, x: 0, y: 0 };
  /** 360° pictures: look around from the spot by dragging (null: look the way the view faces) */
  private pano = false;
  private spotLook: { yaw: number; pitch: number } | null = null;
  private flySpeed = 12;
  private last = performance.now();
  private swayT = 0;
  private ro: ResizeObserver;
  private needsRender = true;

  constructor(private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x000000, 0);
    host.appendChild(this.renderer.domElement);
    this.renderer.domElement.setAttribute('aria-label', '3D preview of the build');
    this.renderer.domElement.tabIndex = 0;

    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uPal: { value: this.palTex },
        uLayer: { value: this.layerTex },
        uPalW: { value: 1 },
        uGround: { value: -1e9 },
        uTex: { value: new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1) },
        uTextured: { value: 0 },
        uFog: { value: new THREE.Color(0.75, 0.85, 1) },
        uFogFar: { value: 2000 },
        uAnimOn: { value: 0 },
        uAnimT: { value: 0 },
        uAnimDur: { value: 1 },
      },
    });

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.addEventListener('change', () => (this.needsRender = true));
    this.controls.addEventListener('start', () => {
      if (this.mode !== 'orbit') this.setMode('orbit', false);
    });

    this.scene.add(this.grid, this.spot);
    this.camera.position.set(40, 30, -30);
    this.controls.target.set(0, 10, 30);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.bindFly();
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  setFog(color: string) {
    (this.mat.uniforms.uFog.value as THREE.Color).set(color);
    this.needsRender = true;
  }

  // ---------- content ----------

  setBuild(b: BuildData) {
    const P = Math.max(1, b.colors.length);
    const pal = new Uint8Array(P * 6 * 4);
    const lay = new Float32Array(P * 6).fill(-1);
    for (let i = 0; i < b.colors.length; i++) for (let f = 0; f < 6; f++) {
      const o = (f * P + i) * 4;
      pal[o] = b.colors[i][f][0]; pal[o + 1] = b.colors[i][f][1]; pal[o + 2] = b.colors[i][f][2]; pal[o + 3] = 255;
      if (b.layers) lay[f * P + i] = b.layers[i][f];
    }
    this.palTex.dispose();
    this.palTex = new THREE.DataTexture(pal, P, 6, THREE.RGBAFormat);
    this.palTex.colorSpace = THREE.NoColorSpace;
    this.palTex.needsUpdate = true;
    this.layerTex.dispose();
    this.layerTex = new THREE.DataTexture(lay, P, 6, THREE.RedFormat, THREE.FloatType);
    this.layerTex.needsUpdate = true;
    this.mat.uniforms.uPal.value = this.palTex;
    this.mat.uniforms.uLayer.value = this.layerTex;
    this.mat.uniforms.uPalW.value = P;
    this.mat.uniforms.uTextured.value = b.layers && this.texArray ? 1 : 0;

    if (this.mesh) { this.scene.remove(this.mesh); this.mesh.geometry.dispose(); }
    const box = new THREE.BoxGeometry(1, 1, 1).translate(0.5, 0.5, 0.5);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = box.index;
    geo.setAttribute('position', box.getAttribute('position'));
    geo.setAttribute('normal', box.getAttribute('normal'));
    geo.setAttribute('uv', box.getAttribute('uv'));
    geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(Float32Array.from(b.pos), 3));
    geo.setAttribute('aBlock', new THREE.InstancedBufferAttribute(Float32Array.from(b.block), 1));
    this.stopBuildAnimation();
    this.setAnimAttributes(geo, b.count, null);
    geo.instanceCount = b.count;
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);

    // bounds for the orbit camera
    if (b.count) {
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < b.count; i++) for (let a = 0; a < 3; a++) {
        const v = b.pos[i * 3 + a];
        if (v < mn[a]) mn[a] = v;
        if (v + 1 > mx[a]) mx[a] = v + 1;
      }
      // include the spot itself
      for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], 0); mx[a] = Math.max(mx[a], a === 1 ? 2 : 1); }
      this.center.set((mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2);
      this.radius = Math.max(8, Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) / 2);
      this.mat.uniforms.uFogFar.value = this.radius * 8 + 200;
      // typed distances have no limit: keep the whole build inside the clip range, and the depth precise enough
      this.camera.far = Math.max(5000, this.radius * 10);
      this.camera.near = Math.min(1, Math.max(0.05, this.radius / 2500));
      this.camera.updateProjectionMatrix();
    }
    this.needsRender = true;
  }

  private buildAnim: { t0: number; total: number; done: () => void } | null = null;

  private setAnimAttributes(geo: THREE.BufferGeometry, count: number, plan: { t: Float32Array; k: Float32Array; q: Float32Array; delay: Uint16Array } | null) {
    const n = Math.max(1, count);
    const q = plan ? plan.q : new Float32Array(n * 4).map((_, i) => (i % 4 === 3 ? 1 : 0));
    geo.setAttribute('aT0', new THREE.InstancedBufferAttribute(plan ? plan.t : new Float32Array(n * 3), 3));
    geo.setAttribute('aK0', new THREE.InstancedBufferAttribute(plan ? plan.k : new Float32Array(n).fill(1), 1));
    geo.setAttribute('aQ0', new THREE.InstancedBufferAttribute(q, 4));
    geo.setAttribute('aDelay', new THREE.InstancedBufferAttribute(plan ? Float32Array.from(plan.delay) : new Float32Array(n), 1));
  }

  /** Plays a build animation (from export/animate.ts) on the current build; resolves when every block is in place. */
  playBuildAnimation(plan: { count: number; t: Float32Array; k: Float32Array; q: Float32Array; delay: Uint16Array; dur: number; total: number }): Promise<void> {
    if (!this.mesh) return Promise.resolve();
    this.stopBuildAnimation();
    this.setAnimAttributes(this.mesh.geometry, plan.count, plan);
    this.mat.uniforms.uAnimOn.value = 1;
    this.mat.uniforms.uAnimT.value = 0;
    this.mat.uniforms.uAnimDur.value = plan.dur;
    this.needsRender = true;
    // a short hold on the start pose, like the 2 ticks in Minecraft before the displays move
    return new Promise(done => { this.buildAnim = { t0: performance.now() + 400, total: plan.total + 2, done }; });
  }

  stopBuildAnimation() {
    if (!this.buildAnim && !this.mat.uniforms.uAnimOn.value) return;
    const done = this.buildAnim?.done;
    this.buildAnim = null;
    this.mat.uniforms.uAnimOn.value = 0;
    this.needsRender = true;
    done?.();
  }

  get animating() { return !!this.buildAnim; }

  /** Textures from a Minecraft jar or resource pack: one layer per texture, all the same size. */
  setTextures(layers: ImageData[] | null) {
    if (this.texArray) { this.texArray.dispose(); this.texArray = null; }
    if (layers && layers.length) {
      const s = layers[0].width;
      const data = new Uint8Array(s * s * 4 * layers.length);
      layers.forEach((l, i) => data.set(l.data, i * s * s * 4));
      const t = new THREE.DataArrayTexture(data, s, s, layers.length);
      t.magFilter = THREE.NearestFilter;
      t.minFilter = THREE.NearestMipmapLinearFilter;
      t.generateMipmaps = true;
      t.colorSpace = THREE.NoColorSpace;
      t.needsUpdate = true;
      this.texArray = t;
      this.mat.uniforms.uTex.value = t;
    }
    this.mat.uniforms.uTextured.value = this.texArray ? 1 : 0;
    this.needsRender = true;
  }

  get textured() {
    return !!this.texArray;
  }

  setViewpoint(view: ViewInput, imgAspect: number, far: number, groundY: number, picture?: HTMLCanvasElement | null, showPlane = false, buried = -1e9, pano = false) {
    this.mat.uniforms.uGround.value = buried;
    if (pano !== this.pano) this.spotLook = null;
    this.pano = pano;
    this.renderer.domElement.style.cursor = pano && this.mode === 'spot' ? 'grab' : '';
    this.view = view;
    this.cam = makeCamera(view, imgAspect);
    const c = this.cam;
    const accent = new THREE.Color('#ff4f1f');
    this.spot.clear();
    // the player (0.6 x 1.8 x 0.6) standing on the spot
    const [fx, fy, fz] = feetInBlock(view);
    const body = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(0.6, 1.8, 0.6)), new THREE.LineBasicMaterial({ color: accent }));
    body.position.set(fx, fy + 0.9, fz);
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 12), new THREE.MeshBasicMaterial({ color: accent }));
    eye.position.set(...c.E);
    const spotRing = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.85, 32).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: accent, side: THREE.DoubleSide }));
    spotRing.position.set(fx, fy + 0.02, fz);
    this.spot.add(body, eye, spotRing);
    // frustum: eye to the corners of the picture at the far distance
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) =>
      new THREE.Vector3(...pointAt(c, c.cx0 + (a * c.Wt) / 2, c.cy0 + (b * c.Ht) / 2, far)));
    const E = new THREE.Vector3(...c.E);
    const lines: THREE.Vector3[] = [];
    for (let i = 0; i < 4; i++) lines.push(E, corners[i], corners[i], corners[(i + 1) % 4]);
    const fr = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(lines), new THREE.LineDashedMaterial({ color: accent, dashSize: 1.2, gapSize: 0.8, transparent: true, opacity: 0.85 }));
    fr.computeLineDistances();
    // a 360° picture has no frame: it is all round
    if (!pano) this.spot.add(fr);
    if (this.imagePlane) { (this.imagePlane.material as THREE.MeshBasicMaterial).map?.dispose(); this.imagePlane = undefined; }
    if (picture && showPlane && !pano) {
      const tex = new THREE.CanvasTexture(picture);
      tex.colorSpace = THREE.SRGBColorSpace;
      const g = new THREE.BufferGeometry().setFromPoints([corners[0], corners[1], corners[2], corners[0], corners[2], corners[3]]);
      g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1], 2));
      this.imagePlane = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }));
      this.spot.add(this.imagePlane);
    }
    // ground grid: one line per block, stronger per chunk
    this.grid.clear();
    const size = Math.ceil(Math.min(Math.max(far * 2.2, 64), 8192) / 16) * 16;
    const fine = new THREE.GridHelper(size, size, 0x000000, 0x000000);
    (fine.material as THREE.Material).transparent = true;
    (fine.material as THREE.Material).opacity = 0.07;
    const chunk = new THREE.GridHelper(size, size / 16, 0x000000, 0x000000);
    (chunk.material as THREE.Material).transparent = true;
    (chunk.material as THREE.Material).opacity = 0.22;
    this.grid.add(fine, chunk);
    this.grid.position.set(0, groundY + 0.001, 0);
    this.needsRender = true;
  }

  setGridColor(color: string) {
    this.grid.traverse(o => {
      const m = (o as THREE.LineSegments).material as THREE.LineBasicMaterial | undefined;
      if (m && 'color' in m) m.color.set(color);
    });
    this.needsRender = true;
  }

  // ---------- cameras ----------

  /** Vertical FOV that keeps a 16:9 Minecraft screen fully visible in this canvas. */
  spotFov() {
    if (!this.view) return 70;
    const t = Math.tan((this.view.fov * Math.PI) / 360);
    const aspect = this.camera.aspect;
    const k = Math.max(1, SCREEN_ASPECT / aspect);
    return (Math.atan(t * k) * 360) / Math.PI;
  }

  /** Where the picture should appear on the canvas in spot mode (CSS px), for the ghost overlay. */
  pictureRect() {
    if (!this.cam) return null;
    const w = this.host.clientWidth, h = this.host.clientHeight;
    const t = Math.tan((this.spotFov() * Math.PI) / 360);
    const k = h / (2 * t);
    const c = this.cam;
    return { x: w / 2 + (c.cx0 - c.Wt / 2) * k, y: h / 2 - (c.cy0 + c.Ht / 2) * k, w: c.Wt * k, h: c.Ht * k };
  }

  /** The 16:9 Minecraft screen inside the canvas (CSS px). */
  screenRect() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (!this.view) return { x: 0, y: 0, w, h };
    const t = Math.tan((this.spotFov() * Math.PI) / 360);
    const tMc = Math.tan((this.view.fov * Math.PI) / 360);
    const sh = (h * tMc) / t;
    const sw = Math.min(w, (sh * 16) / 9);
    return { x: (w - sw) / 2, y: (h - sh) / 2, w: sw, h: sh };
  }

  private spotPose(aside = this.stepAside) {
    const c = this.cam!;
    const p = new THREE.Vector3(c.E[0] + c.r[0] * aside, c.E[1], c.E[2] + c.r[2] * aside);
    if (this.pano && this.spotLook) {
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(this.spotLook.pitch, this.spotLook.yaw, 0, 'YXZ'));
      return { p, q, fov: this.spotFov() };
    }
    const m = new THREE.Matrix4().lookAt(p, new THREE.Vector3(c.E[0] + c.f[0] * 10 + c.r[0] * aside, c.E[1] + c.f[1] * 10, c.E[2] + c.f[2] * 10 + c.r[2] * aside), new THREE.Vector3(0, 1, 0));
    return { p, q: new THREE.Quaternion().setFromRotationMatrix(m), fov: this.spotFov() };
  }

  private orbitPose() {
    const c = this.cam;
    // a three-quarter view from the side of the line of sight, a little above
    const side = c ? new THREE.Vector3(c.r[0], 0, c.r[2]) : new THREE.Vector3(1, 0, 0);
    const fwd = c ? new THREE.Vector3(c.f[0], 0, c.f[2]).normalize() : new THREE.Vector3(0, 0, 1);
    const d = this.radius * 2.1;
    const p = this.center.clone().addScaledVector(side, d * 0.85).addScaledVector(fwd, -d * 0.35).add(new THREE.Vector3(0, d * 0.45, 0));
    const m = new THREE.Matrix4().lookAt(p, this.center, new THREE.Vector3(0, 1, 0));
    return { p, q: new THREE.Quaternion().setFromRotationMatrix(m), fov: 50 };
  }

  setMode(mode: CamMode, animate = true, dur = 1400) {
    const prev = this.mode;
    this.mode = mode;
    this.controls.enabled = mode === 'orbit';
    if (mode === 'spot' && prev !== 'spot') this.spotLook = null; // arrive looking the way the view faces
    this.renderer.domElement.style.cursor = this.pano && mode === 'spot' ? 'grab' : '';
    if (mode === 'spot' && this.cam) {
      const t = this.spotPose();
      this.tween(t.p, t.q, t.fov, animate ? dur : 0, () => {});
    } else if (mode === 'orbit' && prev !== 'orbit') {
      const t = this.orbitPose();
      if (prev === 'fly') {
        // keep the current camera, orbit around what is in front of it
        const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
        this.controls.target.copy(this.camera.position).addScaledVector(dir, Math.max(10, this.radius));
      } else {
        this.controls.target.copy(this.center);
        this.tween(t.p, t.q, t.fov, animate ? dur : 0, () => {});
      }
    } else if (mode === 'fly') {
      const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
      this.look.yaw = e.y;
      this.look.pitch = e.x;
      this.camera.fov = 70;
      this.camera.updateProjectionMatrix();
    }
    if (prev !== mode) this.onModeChange(mode);
    this.needsRender = true;
  }

  /** Puts the orbit camera at the overview without animating (first build). */
  frameAll() {
    const t = this.orbitPose();
    this.camera.position.copy(t.p);
    this.camera.quaternion.copy(t.q);
    this.camera.fov = t.fov;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(this.center);
    this.controls.update();
    this.needsRender = true;
  }

  /** The reveal: start beside the build and glide into the spot. Resolves when it arrives. */
  reveal(): Promise<void> {
    const o = this.orbitPose();
    this.mode = 'orbit';
    this.camera.position.copy(o.p);
    this.camera.quaternion.copy(o.q);
    this.camera.fov = o.fov;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(this.center);
    this.needsRender = true;
    this.setMode('spot', true, 3200);
    return new Promise(res => {
      const a = this.anim;
      if (!a) { res(); return; }
      const done = a.done;
      a.done = () => { done(); res(); };
    });
  }

  private tween(p1: THREE.Vector3, q1: THREE.Quaternion, f1: number, dur: number, done: () => void) {
    if (!dur || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.camera.position.copy(p1);
      this.camera.quaternion.copy(q1);
      this.camera.fov = f1;
      this.camera.updateProjectionMatrix();
      if (this.mode === 'orbit') this.controls.update();
      done();
      this.needsRender = true;
      return;
    }
    this.anim = { t0: performance.now(), dur, p0: this.camera.position.clone(), p1, q0: this.camera.quaternion.clone(), q1, f0: this.camera.fov, f1, done };
  }

  // ---------- fly controls ----------

  private bindFly() {
    const el = this.renderer.domElement;
    window.addEventListener('keydown', e => {
      if (this.mode !== 'fly' || (e.target as HTMLElement)?.closest?.('input,select,textarea')) return;
      this.keys.add(e.code);
      if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', e => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
    el.addEventListener('pointerdown', e => {
      const panoSpot = this.mode === 'spot' && this.pano && !this.anim;
      if (this.mode !== 'fly' && !panoSpot) return;
      this.look.drag = true; this.look.x = e.clientX; this.look.y = e.clientY;
      el.setPointerCapture(e.pointerId);
      if (panoSpot) {
        const eu = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
        this.spotLook = { yaw: eu.y, pitch: eu.x };
        el.style.cursor = 'grabbing';
      }
    });
    el.addEventListener('pointermove', e => {
      if (this.mode === 'spot' && this.pano && this.look.drag && this.spotLook) {
        // drag the view like a 360° photo viewer: the picture follows the pointer
        const k = (this.camera.fov * Math.PI) / 180 / Math.max(1, this.host.clientHeight);
        this.spotLook.yaw += (e.clientX - this.look.x) * k;
        this.spotLook.pitch = Math.max(-1.55, Math.min(1.55, this.spotLook.pitch + (e.clientY - this.look.y) * k));
        this.look.x = e.clientX; this.look.y = e.clientY;
        this.camera.quaternion.setFromEuler(new THREE.Euler(this.spotLook.pitch, this.spotLook.yaw, 0, 'YXZ'));
        this.needsRender = true;
        return;
      }
      if (this.mode !== 'fly' || !this.look.drag) return;
      this.look.yaw -= (e.clientX - this.look.x) * 0.004;
      this.look.pitch = Math.max(-1.55, Math.min(1.55, this.look.pitch - (e.clientY - this.look.y) * 0.004));
      this.look.x = e.clientX; this.look.y = e.clientY;
      this.camera.quaternion.setFromEuler(new THREE.Euler(this.look.pitch, this.look.yaw, 0, 'YXZ'));
      this.needsRender = true;
    });
    el.addEventListener('pointerup', () => {
      this.look.drag = false;
      if (this.mode === 'spot' && this.pano) el.style.cursor = 'grab';
    });
    el.addEventListener('wheel', e => {
      if (this.mode !== 'fly') return;
      this.flySpeed = Math.max(2, Math.min(80, this.flySpeed * (e.deltaY > 0 ? 0.85 : 1.18)));
      e.preventDefault();
    }, { passive: false });
  }

  // ---------- loop ----------

  private resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    if (this.mode === 'spot') this.camera.fov = this.spotFov();
    this.camera.updateProjectionMatrix();
    this.needsRender = true;
    this.onResize();
  }
  onResize: () => void = () => {};

  private frame() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (this.anim) {
      const a = this.anim;
      let k = Math.min(1, (now - a.t0) / a.dur);
      k = k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
      this.camera.position.lerpVectors(a.p0, a.p1, k);
      this.camera.quaternion.slerpQuaternions(a.q0, a.q1, k);
      this.camera.fov = a.f0 + (a.f1 - a.f0) * k;
      this.camera.updateProjectionMatrix();
      if (k >= 1) { this.anim = null; if (this.mode === 'orbit') this.controls.update(); a.done(); }
      this.needsRender = true;
    } else if (this.mode === 'spot' && this.cam) {
      let aside = this.stepAside;
      if (this.sway) { this.swayT += dt; aside = Math.sin(this.swayT * 1.3) * Math.max(1.5, this.stepAside || 3); }
      const t = this.spotPose(aside);
      if (!this.camera.position.equals(t.p) || this.camera.fov !== t.fov) {
        this.camera.position.copy(t.p);
        this.camera.quaternion.copy(t.q);
        this.camera.fov = t.fov;
        this.camera.updateProjectionMatrix();
        this.needsRender = true;
      }
    } else if (this.mode === 'fly' && this.keys.size) {
      const v = new THREE.Vector3();
      if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) v.z -= 1;
      if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) v.z += 1;
      if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) v.x -= 1;
      if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) v.x += 1;
      const up = (this.keys.has('Space') || this.keys.has('KeyE') ? 1 : 0) - (this.keys.has('ShiftLeft') || this.keys.has('KeyQ') ? 1 : 0);
      v.applyQuaternion(this.camera.quaternion);
      v.y += up;
      if (v.lengthSq()) {
        this.camera.position.addScaledVector(v.normalize(), this.flySpeed * dt * (this.keys.has('ControlLeft') ? 3 : 1));
        this.needsRender = true;
      }
    }
    if (this.mode === 'orbit' && this.controls.update()) this.needsRender = true;
    if (this.buildAnim) {
      const ticks = ((now - this.buildAnim.t0) / 1000) * 20;
      this.mat.uniforms.uAnimT.value = ticks;
      this.needsRender = true;
      if (ticks >= this.buildAnim.total) this.stopBuildAnimation();
    }
    if (this.cam) {
      // the player outline surrounds the eye: hide it when looking from (near) the spot
      const near = this.camera.position.distanceTo(new THREE.Vector3(...this.cam.E)) < 1.5;
      if (this.spot.visible === near) { this.spot.visible = !near; this.needsRender = true; }
    }
    if (this.needsRender) {
      this.renderer.render(this.scene, this.camera);
      this.needsRender = false;
      this.onRender();
    }
  }
  onRender: () => void = () => {};

  markDirty() {
    this.needsRender = true;
  }

  async screenshot(): Promise<Blob> {
    this.renderer.render(this.scene, this.camera);
    return new Promise((res, rej) => this.renderer.domElement.toBlob(b => (b ? res(b) : rej(new Error('no image'))), 'image/png'));
  }
}
