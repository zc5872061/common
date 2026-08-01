import * as THREE from "three/webgpu";
import {
  color,
  float,
  mix,
  normalLocal,
  normalMap,
  positionLocal,
  texture,
  textureLevel,
  uniform,
  uv,
  vec2,
  vec3,
} from "three/tsl";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { parallaxOcclusionUV } from "./ParallaxOcclusion.js";

const canvas = document.querySelector("#scene");
const renderer = new THREE.WebGPURenderer({ canvas, antialias: true, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x07111a, 1);
renderer.shadowMap.enabled = true;
await renderer.init();

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x07111a, 8, 15);

const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 30);
camera.position.set(0, 0.25, 11.0);

const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0, 0);
controls.enableDamping = true;
controls.enablePan = false;
controls.minDistance = 7.0;
controls.maxDistance = 14;
controls.minPolarAngle = Math.PI * 0.34;
controls.maxPolarAngle = Math.PI * 0.66;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.72;

const heightMap = await new THREE.TextureLoader().loadAsync("./assets/spom_pebble_height_linear_8.png");
heightMap.colorSpace = THREE.NoColorSpace;
heightMap.wrapS = THREE.RepeatWrapping;
heightMap.wrapT = THREE.RepeatWrapping;
heightMap.magFilter = THREE.LinearFilter;
heightMap.minFilter = THREE.LinearMipmapLinearFilter;
heightMap.anisotropy = renderer.getMaxAnisotropy();

const heightWorld = uniform(0.18);
const shellColor = color(0xa855f7);
const darkShellColor = color(0x21052f);

const modelProfiles = {
  cylinder: {
    label: "圆柱",
    radius: 1.22,
    height: 4.0,
    aroundTiles: 12,
    makeGeometry(segments, rows) {
      return new THREE.CylinderGeometry(this.radius, this.radius, this.height, segments, rows, true);
    },
    makeCoreGeometry() {
      return new THREE.CylinderGeometry(this.radius - 0.006, this.radius - 0.006, this.height, 96, 1, true);
    },
    curvature(tilesAround) {
      return [2 * Math.PI / tilesAround, 0];
    },
    centerY: 0,
  },
  sphere: {
    label: "Sphere",
    radius: 1.48,
    height: 2.96,
    aroundTiles: 8,
    makeGeometry(segments, rows) {
      return new THREE.SphereGeometry(this.radius, segments, rows);
    },
    makeCoreGeometry() {
      return new THREE.SphereGeometry(this.radius - 0.006, 96, 64);
    },
    // No analytic curvature is supplied here. This intentionally exercises
    // ParallaxOcclusion.js's screen-space local curvature fallback.
    curvature: null,
    poleCoverageFallback: true,
    centerY: -0.52,
  },
};

const keyLight = new THREE.DirectionalLight(0xffe2ba, 3.2);
keyLight.position.set(-3.8, 5.5, 4.2);
keyLight.castShadow = true;
scene.add(keyLight);
scene.add(new THREE.HemisphereLight(0x6bb7f7, 0x07111a, 1.4));

function buildHeightNormal(uvNode, sampleHeightAt, texel, worldDepth) {
  const left = sampleHeightAt(uvNode.sub(vec2(texel * 2, 0))).r;
  const right = sampleHeightAt(uvNode.add(vec2(texel * 2, 0))).r;
  const down = sampleHeightAt(uvNode.sub(vec2(0, texel * 2))).r;
  const up = sampleHeightAt(uvNode.add(vec2(0, texel * 2))).r;
  const strength = worldDepth.div(4 * texel);
  return normalMap(
    vec3(left.sub(right).mul(strength), down.sub(up).mul(strength), 1.0)
      .normalize()
      .mul(0.5)
      .add(0.5)
  );
}

function createSurfaceMaterial({ profile, tint, vertexDisplace = false, shell = false, steps = 20 }) {
  const material = new THREE.MeshStandardNodeMaterial();
  const texel = 1 / 512;
  const tileAround = (2 * Math.PI * profile.radius) / profile.aroundTiles;
  const tilesAlong = Math.max(2, Math.round(profile.height / tileAround));
  const baseUV = uv();
  const rawSurfaceUV = baseUV.mul(vec2(profile.aroundTiles, tilesAlong));
  // A latitude/longitude sphere has no well-defined U direction at either
  // pole: all U values of that vertex map to the same point. Fade relief out
  // around the poles so a tiled height map cannot collapse into a pinwheel.
  let poleFade = float(1);
  let surfaceUV = rawSurfaceUV;
  if (profile.poleCoverageFallback) {
    const poleDistance = baseUV.y.min(baseUV.y.oneMinus());
    poleFade = poleDistance.smoothstep(0.035, 0.12);
    const poleSurfaceUV = vec2(float(profile.aroundTiles * 0.5), baseUV.y.mul(tilesAlong));
    surfaceUV = mix(poleSurfaceUV, rawSurfaceUV, poleFade);
  }
  const flatHeightAt = (coord = surfaceUV) => texture(heightMap, coord);
  let resolvedUV = surfaceUV;
  let heightAt = flatHeightAt;
  let coverage = null;
  const reliefDepth = heightWorld.mul(poleFade);

  if (shell) {
    // The important path: a shell inflated by the maximum relief depth, plus
    // curvature-aware POM coverage. Rays that pass the cylindrical horizon
    // miss and are alpha-tested away by the shell coverage path.
    const options = {
      uvNode: surfaceUV,
      scale: reliefDepth.div(tileAround),
      minLayers: Math.max(8, Math.round(steps * 0.75)),
      maxLayers: Math.min(160, steps * 4),
      silhouette: true,
      silhouetteBounds: [-1e6, 1e6],
      curvedSilhouette: true,
    };
    if (profile.curvature) options.curvature = profile.curvature(profile.aroundTiles);
    const pom = parallaxOcclusionUV(heightMap, options);
    const normalPom = parallaxOcclusionUV(heightMap, options);
    resolvedUV = pom.uv;
    coverage = pom.coverage;
    if (profile.poleCoverageFallback) {
      // Tangent/curvature are undefined at the exact pole. The cap is a
      // smooth base sphere, so it cannot be a curved-horizon miss.
      coverage = mix(coverage, float(1), poleFade.oneMinus());
    }
    heightAt = (coord = resolvedUV) => pom.sample(heightMap, coord);
    const normalHeightAt = (coord) => textureLevel(heightMap, coord, 0);
    material.normalNode = buildHeightNormal(normalPom.uv, normalHeightAt, texel, reliefDepth);
    // A Shell-SPOM mesh lives at maximum relief depth. At a sphere pole it
    // must converge back to the base sphere, not sample one arbitrary U.
    material.positionNode = positionLocal.add(normalLocal.mul(reliefDepth));
    material.opacityNode = coverage;
    material.alphaTestNode = float(0.5);
    material.alphaToCoverage = true;
  } else {
    material.normalNode = buildHeightNormal(surfaceUV, flatHeightAt, texel, reliefDepth);
    if (vertexDisplace) {
      material.positionNode = positionLocal.add(normalLocal.mul(flatHeightAt().r.mul(reliefDepth)));
    }
  }

  const height = heightAt(resolvedUV).r.mul(poleFade);
  material.colorNode = mix(darkShellColor, tint, height.mul(0.82).add(0.18));
  material.roughnessNode = mix(float(0.8), float(0.32), height);
  material.metalnessNode = float(0.18);
  return material;
}

const pom = new THREE.Mesh();
const displaced = new THREE.Mesh();
const shellCore = new THREE.Mesh();
const shell = new THREE.Mesh();

[pom, displaced, shell, shellCore].forEach((mesh) => {
  mesh.position.x = mesh === pom ? -3.2 : mesh === displaced ? 0 : 3.2;
});
[pom, displaced, shell, shellCore].forEach((mesh) => {
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
});

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(22, 22),
  new THREE.MeshStandardNodeMaterial({ color: 0x07111a, roughness: 0.96, metalness: 0.05 })
);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -2.05;
floor.receiveShadow = true;
scene.add(floor);

const grid = new THREE.GridHelper(16, 20, 0x23536b, 0x153444);
grid.position.y = -2.03;
scene.add(grid);

let shellSteps = 20;
let activeProfile = null;
function replaceMeshGeometryAndMaterial(mesh, geometry, material) {
  mesh.geometry?.dispose();
  mesh.material?.dispose();
  mesh.geometry = geometry;
  mesh.material = material;
  mesh.material.wireframe = document.querySelector("#wireframe").checked;
}

function buildTangents(geometry) {
  geometry.computeTangents();
  return geometry;
}

function setModel(name) {
  activeProfile = modelProfiles[name];
  const profile = activeProfile;
  replaceMeshGeometryAndMaterial(
    pom,
    buildTangents(profile.makeGeometry(72, name === "sphere" ? 48 : 1)),
    createSurfaceMaterial({ profile, tint: color(0x2a9fc5) })
  );
  replaceMeshGeometryAndMaterial(
    displaced,
    buildTangents(profile.makeGeometry(192, name === "sphere" ? 128 : 128)),
    createSurfaceMaterial({ profile, tint: color(0xc86b20), vertexDisplace: true })
  );
  replaceMeshGeometryAndMaterial(
    shell,
    buildTangents(profile.makeGeometry(96, name === "sphere" ? 64 : 1)),
    createSurfaceMaterial({ profile, tint: shellColor, shell: true, steps: shellSteps })
  );
  replaceMeshGeometryAndMaterial(
    shellCore,
    profile.makeCoreGeometry(),
    new THREE.MeshStandardNodeMaterial({ color: 0x26072f, roughness: 0.7, metalness: 0.16 })
  );

  [pom, displaced, shell, shellCore].forEach((mesh) => {
    mesh.position.y = profile.centerY;
  });
  document.querySelectorAll(".model").forEach((button) => {
    button.classList.toggle("active", button.dataset.model === name);
  });
}

function rebuildShell() {
  const profile = activeProfile;
  const oldMaterial = shell.material;
  shell.material = createSurfaceMaterial({ profile, tint: shellColor, shell: true, steps: shellSteps });
  shell.material.wireframe = document.querySelector("#wireframe").checked;
  oldMaterial.dispose();
}

function resize() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

function syncHeight() {
  const value = Number(document.querySelector("#height").value);
  heightWorld.value = value;
  document.querySelector("#heightValue").textContent = value.toFixed(2);
}

function syncSteps() {
  shellSteps = Number(document.querySelector("#steps").value);
  document.querySelector("#stepsValue").textContent = String(shellSteps);
  rebuildShell();
}

document.querySelector("#height").addEventListener("input", syncHeight);
document.querySelector("#steps").addEventListener("input", syncSteps);
document.querySelectorAll(".model").forEach((button) => {
  button.addEventListener("click", () => setModel(button.dataset.model));
});
document.querySelector("#autoRotate").addEventListener("change", (event) => {
  controls.autoRotate = event.target.checked;
});
document.querySelector("#wireframe").addEventListener("change", (event) => {
  [pom, displaced, shell, shellCore].forEach((mesh) => {
    mesh.material.wireframe = event.target.checked;
  });
});
document.querySelector("#reset").addEventListener("click", () => {
  camera.position.set(0, 0.25, 11.0);
  controls.target.set(0, 0, 0);
  controls.update();
});

window.addEventListener("resize", resize);
syncHeight();
setModel("cylinder");
resize();

renderer.setAnimationLoop(() => {
  controls.update();
  renderer.render(scene, camera);
});
