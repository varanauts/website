import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { loadRing } from '../utils/loadRing.js';

const GLOW_VERTEX_SHADER = `
  #include <clipping_planes_pars_vertex>
  varying vec2 vUv;

  void main() {
    vUv = uv;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    #include <clipping_planes_vertex>
  }
`;

const GLOW_FRAGMENT_SHADER = `
  #include <clipping_planes_pars_fragment>
  uniform sampler2D uEmissiveMap;
  uniform float uIntensity;
  varying vec2 vUv;

  void main() {
    #include <clipping_planes_fragment>
    vec3 em = texture2D(uEmissiveMap, vUv).rgb;
    float lum = max(em.r, max(em.g, em.b));
    if (lum < 0.02) discard;

    vec3 deepEmber = mix(
      vec3(1.0, 0.28, 0.0),
      vec3(1.0, 0.84, 0.24),
      smoothstep(0.15, 0.95, lum)
    );
    gl_FragColor = vec4(deepEmber, clamp(lum * uIntensity, 0.0, 1.0));
  }
`;

const DEFAULT_CAM_POS = new THREE.Vector3(0, 0, 4.1);
const DEFAULT_TARGET = new THREE.Vector3(0, 0, 0);
const IDENTITY_QUAT = new THREE.Quaternion();
const TRANSITION_DURATION = 0.15;

const isMobileViewport = () =>
  typeof window !== 'undefined' &&
  (window.matchMedia('(pointer: coarse)').matches || window.innerWidth <= 768);

function easeOutQuart(t) {
  return 1 - Math.pow(1 - t, 4);
}

/**
 * Renders the spinning Andvaranaut ring on full-viewport canvases so it can
 * physically move and scale between hero mode (centered behind/in front of
 * "Varanaut") and corner mode (compact top-left home button).
 */
export function createRingScene(
  backCanvas,
  frontCanvas,
  interactionEl = backCanvas,
  homeLinkEl = null,
  initialMode = 'hero'
) {
  // On mobile, render WebGL directly onto frontCanvas (no 2D glow blur pass)
  // to avoid iOS WebKit WebGL->2D drawImage stalls every frame.
  const directFrontWebGL = isMobileViewport();
  const webglCanvas = directFrontWebGL ? frontCanvas : document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({
    canvas: webglCanvas,
    antialias: true,
    alpha: true,
    powerPreference: 'default',
  });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, directFrontWebGL ? 1.25 : 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.localClippingEnabled = true;

  const backCtx = backCanvas.getContext('2d');
  const frontCtx = directFrontWebGL ? null : frontCanvas.getContext('2d');

  // Quarter-resolution offscreen canvases for desktop optical ember bloom
  const glowCanvas = directFrontWebGL ? null : document.createElement('canvas');
  const glowCtx = glowCanvas ? glowCanvas.getContext('2d') : null;
  const glowBlurCanvas = directFrontWebGL ? null : document.createElement('canvas');
  const glowBlurCtx = glowBlurCanvas ? glowBlurCanvas.getContext('2d') : null;

  const scene = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
  camera.position.copy(DEFAULT_CAM_POS);
  camera.lookAt(DEFAULT_TARGET);

  // Studio environment reflections for deep mirror-polished antique gold
  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  const envTarget = pmremGenerator.fromScene(new RoomEnvironment(), 0.04);
  scene.environment = envTarget.texture;
  scene.environmentIntensity = 1.3;
  pmremGenerator.dispose();

  // Key & rim lights to accentuate rounded form and carved rune normals
  const keyLight = new THREE.DirectionalLight(0xfff4e0, 2.2);
  keyLight.position.set(4, 5, 5);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0xdce8ff, 1.0);
  rimLight.position.set(-4, -2, -4);
  scene.add(rimLight);

  // Faint warm ember point light synced to the rune pulse
  const emberLight = new THREE.PointLight(0xff7b14, 1.1, 5);
  emberLight.position.set(0, 0.1, 1.2);
  scene.add(emberLight);

  // Damped orbit controls attached to the drag surface in hero mode
  const controls = new OrbitControls(camera, interactionEl);
  controls.enableZoom = false;
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;

  // Hierarchy:
  //   flightGroup: screen-space position & scale between hero center and corner
  //   orbitGroup:  captures user's orbited camera angle so transitions slerp smoothly
  //   pivot:       canonical diagonal tilt
  //   ring:        continuous Y-axis spin
  const flightGroup = new THREE.Group();
  scene.add(flightGroup);

  const orbitGroup = new THREE.Group();
  flightGroup.add(orbitGroup);

  const pivot = new THREE.Group();
  pivot.rotation.set(0.32, 0, -0.22);
  orbitGroup.add(pivot);

  // Clipping planes split the ring into front half and back half relative to the camera.
  // NO_CLIP_PLANE keeps NUM_CLIPPING_PLANES constant at 1 in corner/transition mode
  // so Three.js never recompiles shaders on the first navigation click.
  const frontPlane = new THREE.Plane();
  const backPlane = new THREE.Plane();
  const NO_CLIP_PLANE = new THREE.Plane(new THREE.Vector3(0, 0, 1), 1000);
  const camDir = new THREE.Vector3();
  const negCamDir = new THREE.Vector3();
  const tempProj = new THREE.Vector3();

  const ringMaterials = [];
  const glowMeshes = [];
  const glowUniformsList = [];

  let ring = null;
  let rafId = null;
  let running = false;
  let disposed = false;
  let elapsed = 0;
  let currentPulse = 1.0;

  let mode = initialMode === 'corner' || initialMode === 'inline' ? initialMode : 'hero';
  let hovered = false;
  let hoverScale = 1.0;
  let isMobile = isMobileViewport();
  let initializedSize = false;
  let lastDpr = 0;
  let lastFrontRect = null;
  let lastBackRect = null;
  let cornerFrameAccum = 0;
  let cornerBox = { left: 20, top: 14, width: 64, height: 64 };

  // Viewport world-space dimensions at z = 0 from default camera distance 4.1
  let viewportW = window.innerWidth || 1280;
  let viewportH = window.innerHeight || 720;
  let visHeight = 2 * 4.1 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  let visWidth = visHeight * (viewportW / viewportH);

  // Target transforms for each mode
  let heroScale = 1.0;
  let inlineBaseX = 0;
  let inlineBaseY = 0;
  let inlineScale = 0.14;
  let cornerX = 0;
  let cornerY = 0;
  let cornerScale = 0.12;

  // Current animated transform
  let currentX = 0;
  let currentY = 0;
  let currentScale = 1.0;

  // Physical flight transition state
  let transitioning = false;
  let transitionStartTime = 0;
  let transitionProgress = 1;
  let startX = 0;
  let startY = 0;
  let startScale = 1.0;
  const startOrbitQuat = new THREE.Quaternion();
  const tempInvCamQuat = new THREE.Quaternion();

  const clock = new THREE.Clock();

  controls.enabled = mode === 'hero';

  function resetCameraImmediately() {
    camera.position.copy(DEFAULT_CAM_POS);
    controls.target.copy(DEFAULT_TARGET);
    camera.lookAt(DEFAULT_TARGET);
    const prevDamping = controls.enableDamping;
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = prevDamping;
    camera.updateMatrixWorld();
  }

  function computeTargets() {
    visHeight = 2 * 4.1 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    visWidth = visHeight * camera.aspect;
    heroScale = Math.min(1, (visWidth * 0.68) / 2.01);

    const rect = homeLinkEl?.getBoundingClientRect();
    const fallback = viewportW <= 640
      ? { left: 18, top: Math.max(0, viewportH - 49), width: 36, height: 36 }
      : { left: 24, top: 16, width: 40, height: 40 };
    cornerBox = rect && rect.width > 0 && rect.height > 0 ? rect : fallback;

    const cx = cornerBox.left + cornerBox.width / 2;
    const cy = cornerBox.top + cornerBox.height / 2;
    const ndcX = (cx / viewportW) * 2 - 1;
    const ndcY = -(cy / viewportH) * 2 + 1;

    cornerX = ndcX * (visWidth / 2);
    cornerY = ndcY * (visHeight / 2);
    cornerScale = (cornerBox.width * 0.88 * (visHeight / viewportH)) / 2.01;

    const slotEl = document.querySelector('[data-ring-slot]');
    const slotRect = slotEl?.getBoundingClientRect();
    if (slotRect && slotRect.width > 0 && slotRect.height > 0) {
      const scx = slotRect.left + slotRect.width / 2;
      const scy = slotRect.top + window.scrollY + slotRect.height / 2;
      const slotNdcX = (scx / viewportW) * 2 - 1;
      const slotNdcY = -(scy / viewportH) * 2 + 1;
      inlineBaseX = slotNdcX * (visWidth / 2);
      inlineBaseY = slotNdcY * (visHeight / 2);
      const targetDiameterPx = Math.max(slotRect.height * 1.15, slotRect.width * 0.9);
      inlineScale = (targetDiameterPx * (visHeight / viewportH)) / 2.01;
    }
  }

  function getTargetForMode(m) {
    if (m === 'corner') {
      return { x: cornerX, y: cornerY, scale: cornerScale };
    }
    if (m === 'inline') {
      return { x: inlineBaseX, y: inlineBaseY, scale: inlineScale };
    }
    return { x: 0, y: 0, scale: heroScale };
  }

  function syncCanvasScrollTransform() {
    if (mode === 'hero' || mode === 'inline') {
      const t = `translate3d(0, ${-window.scrollY}px, 0)`;
      backCanvas.style.transform = t;
      frontCanvas.style.transform = t;
    } else {
      backCanvas.style.transform = '';
      frontCanvas.style.transform = '';
    }
  }

  function snapToMode(m) {
    const t = getTargetForMode(m);
    currentX = t.x;
    currentY = t.y;
    currentScale = t.scale;
    flightGroup.position.set(currentX, currentY, 0);
    flightGroup.scale.setScalar(currentScale * hoverScale);
  }

  function resize() {
    // Measure the actual CSS box of frontCanvas (matches `inset: 0; width/height: 100%`)
    // so mobile address-bar show/hide never stretches the ring into an oval.
    const width = frontCanvas.clientWidth || window.innerWidth;
    const height = frontCanvas.clientHeight || window.innerHeight;
    if (width === 0 || height === 0) return;

    const nextIsMobile = isMobileViewport();
    const nextDpr = Math.min(window.devicePixelRatio, nextIsMobile ? 1.25 : 2);
    isMobile = nextIsMobile;

    if (
      initializedSize &&
      width === viewportW &&
      height === viewportH &&
      nextDpr === lastDpr
    ) {
      computeTargets();
      if (!transitioning) {
        snapToMode(mode);
      }
      return;
    }

    initializedSize = true;
    viewportW = width;
    viewportH = height;
    lastDpr = nextDpr;
    lastFrontRect = null;
    lastBackRect = null;
    cornerFrameAccum = 0;

    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(nextDpr);
    renderer.setSize(width, height, false);

    computeTargets();
    if (!transitioning) {
      snapToMode(mode);
    }

    const pw = webglCanvas.width;
    const ph = webglCanvas.height;

    backCanvas.width = pw;
    backCanvas.height = ph;
    if (!directFrontWebGL) {
      frontCanvas.width = pw;
      frontCanvas.height = ph;
      glowCanvas.width = Math.max(1, Math.round(pw / 4));
      glowCanvas.height = Math.max(1, Math.round(ph / 4));
      glowBlurCanvas.width = glowCanvas.width;
      glowBlurCanvas.height = glowCanvas.height;
    }
  }

  function computeRingCrop(wideBlur, includeGlowPad) {
    const pw = webglCanvas.width;
    const ph = webglCanvas.height;
    const dpr = pw / Math.max(viewportW, 1);

    tempProj.copy(flightGroup.position).project(camera);
    const cx = (tempProj.x * 0.5 + 0.5) * viewportW;
    const cy = (-tempProj.y * 0.5 + 0.5) * viewportH;

    const r = 1.15 * currentScale * hoverScale;
    const d = camera.position.distanceTo(flightGroup.position);
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const denom = Math.sqrt(Math.max(0.01, d * d - r * r));
    const halfCss = ((r / denom) / tanHalfFov) * (viewportH / 2);
    const pad = includeGlowPad ? Math.ceil(wideBlur * 2.5) + 12 : 16;
    const radius = halfCss + pad;

    const cssX = Math.max(0, Math.floor(cx - radius));
    const cssY = Math.max(0, Math.floor(cy - radius));
    const cssW = Math.max(1, Math.min(viewportW, Math.ceil(cx + radius)) - cssX);
    const cssH = Math.max(1, Math.min(viewportH, Math.ceil(cy + radius)) - cssY);
    const pxX = Math.max(0, Math.floor(cssX * dpr));
    const pxY = Math.max(0, Math.floor(cssY * dpr));
    return {
      cssX,
      cssY,
      cssW,
      cssH,
      pxX,
      pxY,
      pxW: Math.max(1, Math.min(pw - pxX, Math.ceil(cssW * dpr))),
      pxH: Math.max(1, Math.min(ph - pxY, Math.ceil(cssH * dpr))),
    };
  }

  function renderPass(planes, targetCtx, targetCanvas, pulseFactor, tightBlur, wideBlur, crop = null, prevRect = null, enableGlow = true) {
    renderer.clippingPlanes = planes;

    const sx = crop ? crop.pxX : 0;
    const sy = crop ? crop.pxY : 0;
    const destW = crop ? crop.pxW : targetCanvas.width;
    const destH = crop ? crop.pxH : targetCanvas.height;

    if (crop) {
      // Three.js multiplies setScissor coordinates by pixelRatio internally (Y from bottom).
      // Add a 1 CSS px safety margin so fractional DPR never leaves an uncleared edge pixel.
      const scX = Math.max(0, crop.cssX - 1);
      const scY = Math.max(0, crop.cssY - 1);
      const scW = Math.min(viewportW - scX, crop.cssW + 2);
      const scH = Math.min(viewportH - scY, crop.cssH + 2);
      renderer.setScissorTest(true);
      renderer.setScissor(scX, viewportH - (scY + scH), scW, scH);
    } else {
      renderer.setScissorTest(false);
    }

    // Pass 1: Sharp ring (color write on, glow overlay hidden)
    for (const m of ringMaterials) m.colorWrite = true;
    for (const g of glowMeshes) g.visible = false;
    renderer.render(scene, camera);

    if (targetCtx) {
      if (prevRect) {
        targetCtx.clearRect(prevRect.pxX, prevRect.pxY, prevRect.pxW, prevRect.pxH);
      }
      targetCtx.clearRect(sx, sy, destW, destH);
      if (crop) {
        targetCtx.drawImage(webglCanvas, sx, sy, destW, destH, sx, sy, destW, destH);
      } else {
        targetCtx.drawImage(webglCanvas, 0, 0);
      }

      // Pass 2: Depth-occluded emissive runes into glow buffer (desktop only;
      // mobile relies on the crisp built-in PBR emissive runes with no blur pass)
      if (enableGlow && !isMobile && glowMeshes.length > 0 && glowCtx && glowBlurCtx) {
        for (const m of ringMaterials) m.colorWrite = false;
        for (const g of glowMeshes) g.visible = true;
        renderer.render(scene, camera);

        const gw = Math.max(1, Math.round(destW / 4));
        const gh = Math.max(1, Math.round(destH / 4));

        glowCtx.clearRect(0, 0, glowCtx.canvas.width, glowCtx.canvas.height);
        glowCtx.drawImage(webglCanvas, sx, sy, destW, destH, 0, 0, gw, gh);

        // Restore ring state
        for (const m of ringMaterials) m.colorWrite = true;
        for (const g of glowMeshes) g.visible = false;

        // Blur at quarter resolution, then upscale cleanly onto the target canvas
        const tightBlurQ = (tightBlur / 4).toFixed(2);
        const wideBlurQ = (wideBlur / 4).toFixed(2);

        // Tight hot ember halo
        glowBlurCtx.clearRect(0, 0, gw, gh);
        glowBlurCtx.filter = `blur(${tightBlurQ}px)`;
        glowBlurCtx.drawImage(glowCanvas, 0, 0, gw, gh, 0, 0, gw, gh);
        targetCtx.filter = 'none';
        targetCtx.globalAlpha = Math.min(1, 0.72 * pulseFactor);
        targetCtx.drawImage(glowBlurCanvas, 0, 0, gw, gh, sx, sy, destW, destH);

        // Wide soft atmospheric aura
        glowBlurCtx.clearRect(0, 0, gw, gh);
        glowBlurCtx.filter = `blur(${wideBlurQ}px)`;
        glowBlurCtx.drawImage(glowCanvas, 0, 0, gw, gh, 0, 0, gw, gh);
        targetCtx.globalAlpha = Math.min(1, 0.36 * pulseFactor);
        targetCtx.drawImage(glowBlurCanvas, 0, 0, gw, gh, sx, sy, destW, destH);

        glowBlurCtx.filter = 'none';
        targetCtx.filter = 'none';
        targetCtx.globalAlpha = 1.0;
      }
    }

    if (crop) {
      renderer.setScissorTest(false);
    }

    return { pxX: sx, pxY: sy, pxW: destW, pxH: destH };
  }

  function renderLayered() {
    const scaleRatio = THREE.MathUtils.clamp(
      currentScale / Math.max(heroScale, 0.001),
      0.15,
      1
    );
    const tightBlur = Math.max(1.5, 8 * scaleRatio);
    const wideBlur = Math.max(4, 20 * scaleRatio);

    const useSplitPlanes = mode === 'hero';

    if (!useSplitPlanes) {
      const settledCorner = mode === 'corner' && !transitioning;
      const enableGlow = !isMobile && !settledCorner;
      if (lastBackRect) {
        backCtx.clearRect(lastBackRect.pxX, lastBackRect.pxY, lastBackRect.pxW, lastBackRect.pxH);
        lastBackRect = null;
      }
      const crop = computeRingCrop(wideBlur, enableGlow);
      lastFrontRect = renderPass(
        [NO_CLIP_PLANE],
        frontCtx,
        frontCanvas,
        currentPulse,
        tightBlur,
        wideBlur,
        crop,
        lastFrontRect,
        enableGlow
      );
      return;
    }

    const enableGlow = !isMobile;
    const crop = computeRingCrop(wideBlur, enableGlow);

    camDir.copy(camera.position).normalize();
    negCamDir.copy(camDir).negate();

    // Render back half FIRST so when directFrontWebGL is enabled
    // (frontCanvas === webglCanvas), the final WebGL buffer holds the front half.
    backPlane.setFromNormalAndCoplanarPoint(negCamDir, flightGroup.position);
    lastBackRect = renderPass(
      [backPlane],
      backCtx,
      backCanvas,
      currentPulse,
      tightBlur,
      wideBlur,
      crop,
      lastBackRect,
      enableGlow
    );

    // Front half (closer to camera than ring center) -> frontCanvas (above text)
    frontPlane.setFromNormalAndCoplanarPoint(camDir, flightGroup.position);
    frontPlane.constant += 0.002;
    lastFrontRect = renderPass(
      [frontPlane],
      frontCtx,
      frontCanvas,
      currentPulse,
      tightBlur,
      wideBlur,
      crop,
      lastFrontRect,
      enableGlow
    );
  }

  function setMode(nextMode, { animate = true } = {}) {
    const resolved = nextMode === 'corner' || nextMode === 'inline' ? nextMode : 'hero';
    computeTargets();

    if (resolved === mode) {
      if (!transitioning) {
        snapToMode(mode);
      }
      return;
    }

    // When leaving hero mode, bake the orbited camera rotation into orbitGroup
    // and snap the camera back to default so the ring flies in a direct line
    // and smoothly slerps back to its canonical angle with zero visual pop.
    if (mode === 'hero' && resolved !== 'hero') {
      camera.updateMatrixWorld();
      tempInvCamQuat.copy(camera.quaternion).invert();
      orbitGroup.quaternion.premultiply(tempInvCamQuat);
      resetCameraImmediately();
    }

    startX = currentX;
    startY = currentY;
    startScale = currentScale;
    startOrbitQuat.copy(orbitGroup.quaternion);

    mode = resolved;
    controls.enabled = mode === 'hero';
    syncCanvasScrollTransform();

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (!animate || reducedMotion) {
      transitioning = false;
      transitionProgress = 1;
      orbitGroup.quaternion.copy(IDENTITY_QUAT);
      snapToMode(mode);
      if (!disposed) renderLayered();
      return;
    }

    transitioning = true;
    transitionProgress = 0;
    transitionStartTime = elapsed;
    cornerFrameAccum = 0;
  }

  function setHover(isHovered) {
    hovered = Boolean(isHovered);
  }

  function renderFrame() {
    if (!running || disposed) return;
    rafId = requestAnimationFrame(renderFrame);

    const delta = Math.min(clock.getDelta(), 0.05);
    elapsed += delta;

    // Advance physical ring flight transition
    if (transitioning) {
      const rawT = Math.min(1, (elapsed - transitionStartTime) / TRANSITION_DURATION);
      transitionProgress = rawT;
      const eased = easeOutQuart(rawT);
      const target = getTargetForMode(mode);

      currentX = THREE.MathUtils.lerp(startX, target.x, eased);
      currentY = THREE.MathUtils.lerp(startY, target.y, eased);
      currentScale = THREE.MathUtils.lerp(startScale, target.scale, eased);
      orbitGroup.quaternion.slerpQuaternions(startOrbitQuat, IDENTITY_QUAT, eased);

      if (rawT >= 1) {
        transitioning = false;
        transitionProgress = 1;
        orbitGroup.quaternion.copy(IDENTITY_QUAT);
        snapToMode(mode);
      }
    } else {
      const target = getTargetForMode(mode);
      currentX = target.x;
      currentY = target.y;
      currentScale = target.scale;
    }

    const interactiveSmallMode = mode === 'corner' || mode === 'inline';

    // Smooth hover scale for compact interactive modes
    const desiredHoverScale = interactiveSmallMode && hovered ? 1.12 : 1.0;
    hoverScale += (desiredHoverScale - hoverScale) * Math.min(1, delta * 12);

    // Organic breathing ember pulse (slightly brighter on hover)
    const hoverBoost = interactiveSmallMode && hovered ? 1.18 : 1.0;
    currentPulse =
      (0.88 + 0.12 * Math.sin(elapsed * 2.1) + 0.04 * Math.sin(elapsed * 4.7)) *
      hoverBoost;

    if (ring) {
      const spinSpeed = interactiveSmallMode && hovered ? 1.45 : 0.65;
      ring.rotation.y += delta * spinSpeed;
    }

    const bobAmp = mode === 'hero' ? 0.03 : 0.015;
    const bob = Math.sin(elapsed * 1.2) * bobAmp * currentScale;
    flightGroup.position.set(currentX, currentY + bob, 0);
    flightGroup.scale.setScalar(currentScale * hoverScale);

    for (const m of ringMaterials) {
      if ('emissiveIntensity' in m) {
        m.emissiveIntensity = 2.7 * currentPulse;
      }
    }
    for (const u of glowUniformsList) {
      u.uIntensity.value = 1.0 * currentPulse;
    }
    emberLight.intensity = 1.1 * currentPulse;

    if (controls.enabled && !transitioning) {
      controls.update();
    }

    if (mode === 'corner' && !transitioning && !hovered) {
      cornerFrameAccum += delta;
      if (cornerFrameAccum < 1 / 40) return;
      cornerFrameAccum = 0;
    } else {
      cornerFrameAccum = 0;
    }

    renderLayered();
  }

  function start() {
    if (running || disposed) return;
    running = true;
    clock.getDelta();
    renderFrame();
  }

  function stop() {
    running = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function handleVisibilityChange() {
    if (document.hidden) {
      stop();
    } else if (!disposed) {
      start();
    }
  }

  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => resize())
      : null;
  if (resizeObserver) {
    resizeObserver.observe(frontCanvas);
  }
  window.visualViewport?.addEventListener('resize', resize);
  window.addEventListener('resize', resize);
  window.addEventListener('scroll', syncCanvasScrollTransform, { passive: true });
  document.addEventListener('visibilitychange', handleVisibilityChange);
  resize();
  syncCanvasScrollTransform();
  document.fonts?.ready?.then(() => {
    if (!disposed) {
      computeTargets();
      if (!transitioning) snapToMode(mode);
    }
  });

  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  loadRing(undefined, isMobile ? Math.min(4, maxAniso) : maxAniso)
    .then((loadedRing) => {
      if (disposed) return;
      ring = loadedRing;

      const meshes = [];
      ring.traverse((child) => {
        if (child.isMesh) meshes.push(child);
      });

      for (const mesh of meshes) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of mats) {
          if (!mat) continue;
          if (!ringMaterials.includes(mat)) {
            ringMaterials.push(mat);
          }
          if (mat.emissiveMap) {
            const uniforms = {
              uEmissiveMap: { value: mat.emissiveMap },
              uIntensity: { value: 1.0 },
            };
            const glowMat = new THREE.ShaderMaterial({
              uniforms,
              vertexShader: GLOW_VERTEX_SHADER,
              fragmentShader: GLOW_FRAGMENT_SHADER,
              clipping: true,
              transparent: true,
              depthWrite: false,
              depthTest: true,
              polygonOffset: true,
              polygonOffsetFactor: -2,
              polygonOffsetUnits: -2,
              toneMapped: false,
            });
            const glowMesh = new THREE.Mesh(mesh.geometry, glowMat);
            glowMesh.position.copy(mesh.position);
            glowMesh.quaternion.copy(mesh.quaternion);
            glowMesh.scale.copy(mesh.scale);
            glowMesh.renderOrder = 1;
            glowMesh.visible = false;
            if (mesh.parent) {
              mesh.parent.add(glowMesh);
            }
            glowMeshes.push(glowMesh);
            glowUniformsList.push(uniforms);
          }
        }
      }

      pivot.add(ring);
      if (!running) {
        renderLayered();
      }
    })
    .catch((err) => {
      console.error('Failed to load Andvaranaut ring:', err);
    });

  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    resizeObserver?.disconnect();
    window.visualViewport?.removeEventListener('resize', resize);
    window.removeEventListener('resize', resize);
    window.removeEventListener('scroll', syncCanvasScrollTransform);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    backCanvas.style.transform = '';
    frontCanvas.style.transform = '';
    for (const g of glowMeshes) {
      g.material.dispose();
    }
    controls.dispose();
    envTarget.dispose();
    renderer.dispose();
  }

  return { start, stop, dispose, setMode, setHover };
}
