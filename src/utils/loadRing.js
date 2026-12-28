import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const RING_MODEL_URL = '/assets/models/andvaranaut-ring.glb';

/**
 * Loads the Andvaranaut ring GLB, enables max anisotropic filtering so the
 * 4K runes stay crisp at grazing angles, and tunes emissive intensity so the
 * deeper molten-orange runes stay vivid against a white background.
 */
export function loadRing(url = RING_MODEL_URL, maxAnisotropy = 1) {
  const loader = new GLTFLoader();

  return new Promise((resolve, reject) => {
    loader.load(
      url,
      (gltf) => {
        const root = gltf.scene;

        root.traverse((child) => {
          if (!child.isMesh) return;
          child.frustumCulled = true;

          const materials = Array.isArray(child.material)
            ? child.material
            : [child.material];

          for (const mat of materials) {
            if (!mat) continue;

            if ('emissiveIntensity' in mat) {
              mat.emissiveIntensity = 2.6;
            }

            const maps = [mat.map, mat.emissiveMap, mat.normalMap, mat.roughnessMap];
            for (const tex of maps) {
              if (tex) {
                tex.anisotropy = maxAnisotropy;
                tex.needsUpdate = true;
              }
            }
          }
        });

        resolve(root);
      },
      undefined,
      reject
    );
  });
}
