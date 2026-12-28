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

/**
 * Renders the spinning Andvaranaut ring split across a back canvas (z-index 1)
 * and a front canvas (z-index 3) so the centered "Varanaut" text (z-index 2)
 * sits cleanly inside the orbiting ring, with a quarter-res optical ember
 * bloom halo and subtle breathing pulse tuned for a white background.
 */
export function createRingScene(backCanvas, frontCanvas, interactionEl = backCanvas) {
  const webglCanvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({
    canvas: webglCanvas,
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
  });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.localClippingEnabled = true;

  const backCtx = backCanvas.getContext('2d');
  const frontCtx = frontCanvas.getContext('2d');

  // Quarter-resolution offscreen canvas for fast GPU-blurred optical bloom
  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d');

  const scene = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
  camera.position.set(0, 0, 4.1);
  camera.lookAt(0, 0, 0);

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

  // Damped orbit controls attached to the stage so dragging works over the text
  const controls = new OrbitControls(camera, interactionEl);
  controls.enableZoom = false;
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;

  // Pivot group holds a diagonal tilt so the ring passes in front of and behind the text
  const pivot = new THREE.Group();
  pivot.rotation.set(0.32, 0, -0.22);
  scene.add(pivot);

  // Clipping planes split the ring into front half and back half relative to the camera
  const frontPlane = new THREE.Plane();
  const backPlane = new THREE.Plane();
  const camDir = new THREE.Vector3();
  const negCamDir = new THREE.Vector3();

  const ringMaterials = [];
  const glowMeshes = [];
  const glowUniformsList = [];

  let ring = null;
  let rafId = null;
  let running = false;
  let disposed = false;
  let elapsed = 0;
  let currentPulse = 1.0;
  let responsiveScale = 1.0;
  const clock = new THREE.Clock();

  function resize() {
    const width = backCanvas.clientWidth || window.innerWidth;
    const height = backCanvas.clientHeight || window.innerHeight;
    if (width === 0 || height === 0) return;

    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);

    // Keep full size on desktop, scale down smoothly on portrait/mobile screens
    const visHeight = 2 * 4.1 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const visWidth = visHeight * camera.aspect;
    responsiveScale = Math.min(1, (visWidth * 0.68) / 2.01);
    pivot.scale.setScalar(responsiveScale);

    const pw = webglCanvas.width;
    const ph = webglCanvas.height;

    backCanvas.width = pw;
    backCanvas.height = ph;
    frontCanvas.width = pw;
    frontCanvas.height = ph;

    glowCanvas.width = Math.max(1, Math.round(pw / 4));
    glowCanvas.height = Math.max(1, Math.round(ph / 4));
  }

  function renderHalf(plane, targetCtx, targetCanvas, pulseFactor) {
    renderer.clippingPlanes = [plane];

    // Pass 1: Sharp ring (color write on, glow overlay hidden)
    for (const m of ringMaterials) m.colorWrite = true;
    for (const g of glowMeshes) g.visible = false;
    renderer.render(scene, camera);
    targetCtx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
    targetCtx.drawImage(webglCanvas, 0, 0);

    // Pass 2: Depth-occluded emissive runes into quarter-res glow buffer
    if (glowMeshes.length > 0) {
      for (const m of ringMaterials) m.colorWrite = false;
      for (const g of glowMeshes) g.visible = true;
      renderer.render(scene, camera);

      glowCtx.clearRect(0, 0, glowCanvas.width, glowCanvas.height);
      glowCtx.drawImage(webglCanvas, 0, 0, glowCanvas.width, glowCanvas.height);

      // Restore ring state
      for (const m of ringMaterials) m.colorWrite = true;
      for (const g of glowMeshes) g.visible = false;

      // Composite tight hot ember halo + wide soft atmospheric aura
      targetCtx.filter = 'blur(8px)';
      targetCtx.globalAlpha = Math.min(1, 0.72 * pulseFactor);
      targetCtx.drawImage(glowCanvas, 0, 0, targetCanvas.width, targetCanvas.height);

      targetCtx.filter = 'blur(20px)';
      targetCtx.globalAlpha = Math.min(1, 0.36 * pulseFactor);
      targetCtx.drawImage(glowCanvas, 0, 0, targetCanvas.width, targetCanvas.height);

      targetCtx.filter = 'none';
      targetCtx.globalAlpha = 1.0;
    }
  }

  function renderLayered() {
    camDir.copy(camera.position).normalize();
    negCamDir.copy(camDir).negate();

    // Front half (closer to camera than origin) -> frontCanvas (above text)
    frontPlane.set(camDir, 0.002);
    renderHalf(frontPlane, frontCtx, frontCanvas, currentPulse);

    // Back half (farther from camera than origin) -> backCanvas (behind text)
    backPlane.set(negCamDir, 0);
    renderHalf(backPlane, backCtx, backCanvas, currentPulse);
  }

  function renderFrame() {
    if (!running || disposed) return;
    rafId = requestAnimationFrame(renderFrame);

    const delta = Math.min(clock.getDelta(), 0.05);
    elapsed += delta;

    // Organic breathing ember pulse
    currentPulse =
      0.88 + 0.12 * Math.sin(elapsed * 2.1) + 0.04 * Math.sin(elapsed * 4.7);

    if (ring) {
      ring.rotation.y += delta * 0.65;
      pivot.position.y = Math.sin(elapsed * 1.2) * 0.03 * responsiveScale;
    }

    for (const m of ringMaterials) {
      if ('emissiveIntensity' in m) {
        m.emissiveIntensity = 2.7 * currentPulse;
      }
    }
    for (const u of glowUniformsList) {
      u.uIntensity.value = 1.0 * currentPulse;
    }
    emberLight.intensity = 1.1 * currentPulse;

    controls.update();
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

  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  resize();

  loadRing(undefined, renderer.capabilities.getMaxAnisotropy())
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
    window.removeEventListener('resize', resize);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    for (const g of glowMeshes) {
      g.material.dispose();
    }
    controls.dispose();
    envTarget.dispose();
    renderer.dispose();
  }

  return { start, stop, dispose };
}
