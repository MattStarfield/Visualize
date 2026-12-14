import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import {
  ACCENT_TOKENS,
  MONOCHROME_TOKENS,
  addArchitecturalEdges,
  airVolume,
  baseMount,
  bladeRing,
  boxPlate,
  buildCutawayCylinderGeometry,
  buildGlassVesselGeometry,
  buildLiquidVolumeGeometry,
  combustorRing,
  cutawayCylinder,
  flowRibbon,
  gasVolume,
  gear,
  glassVessel,
  jetPlume,
  liquidVolume,
  mistCone,
  pipe,
  pistonPlunger,
  projectObjectAnchor,
  shaft,
  spring,
  DESIGN_ASPECT,
  SETTLE_MOTION_PX,
  SETTLE_STABLE_FRAMES,
  advanceCamera,
  cameraExtents,
  cameraEase,
  cameraMotionPx,
  clampFrameDt,
  nextStableFrames,
  weightAtRest,
  type CameraPose,
  type CameraTransition,
} from "./engine-a.ts";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ENGINE_A_BUILTIN,
  ENGINE_A_SCHEME_KEYS,
  ENGINE_A_SHARED_KEYS,
  liftTowardWhite,
  resolveEngineAPalette,
} from "./engine-a-palette.mjs";
import {
  paletteForA,
  resolvedPaletteA,
  toneColour,
  accentColour,
  colourRecordOf,
  createClayMaterial,
  lessonShader,
  registeredUniform,
  shaderStatusOf,
  themedColour,
  themedMaterial,
} from "./engine-a.ts";

function assertGeometryClean(geo: THREE.BufferGeometry, label: string): void {
  const pos = geo.getAttribute("position");
  assert.ok(pos && pos.count > 0, `${label}: position attribute must be non-empty`);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    assert.ok(
      Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z),
      `${label}: vertex ${i} has non-finite position (${x}, ${y}, ${z})`,
    );
  }

  const norm = geo.getAttribute("normal");
  if (norm) {
    assert.equal(norm.count, pos.count, `${label}: normal count matches position count`);
    for (let i = 0; i < norm.count; i++) {
      const nx = norm.getX(i);
      const ny = norm.getY(i);
      const nz = norm.getZ(i);
      const len = Math.hypot(nx, ny, nz);
      assert.ok(
        Number.isFinite(len) && len > 0.5 && len < 1.5,
        `${label}: normal ${i} must be unit-length, got ${len}`,
      );
    }
  }
}

function assertGroupMeshesClean(group: THREE.Object3D, label: string): number {
  let meshCount = 0;
  group.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      meshCount++;
      assertGeometryClean(child.geometry, `${label}/${child.name || meshCount}`);
    }
  });
  assert.ok(meshCount > 0, `${label}: expected at least one Mesh`);
  return meshCount;
}

function assertWatertightAndOutward(geo: THREE.BufferGeometry, label: string): void {
  const index = geo.getIndex();
  assert.ok(index && index.count > 0 && index.count % 3 === 0, `${label}: must be indexed triangles`);

  const pos = geo.getAttribute("position") as THREE.BufferAttribute;
  const norm = geo.getAttribute("normal") as THREE.BufferAttribute;
  assert.ok(norm, `${label}: must have normals`);

  const quantize = (i: number): string => {
    const x = Math.round(pos.getX(i) * 1e4);
    const y = Math.round(pos.getY(i) * 1e4);
    const z = Math.round(pos.getZ(i) * 1e4);
    return `${x},${y},${z}`;
  };

  const edgeCounts = new Map<string, number>();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const triN = new THREE.Vector3();
  const avgVN = new THREE.Vector3();

  for (let t = 0; t < index.count; t += 3) {
    const i0 = index.getX(t);
    const i1 = index.getX(t + 1);
    const i2 = index.getX(t + 2);

    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1);
    c.fromBufferAttribute(pos, i2);
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    triN.crossVectors(ab, ac);
    assert.ok(triN.lengthSq() > 1e-12, `${label}: degenerate triangle at ${t / 3}`);
    triN.normalize();

    avgVN.set(
      norm.getX(i0) + norm.getX(i1) + norm.getX(i2),
      norm.getY(i0) + norm.getY(i1) + norm.getY(i2),
      norm.getZ(i0) + norm.getZ(i1) + norm.getZ(i2),
    ).normalize();

    assert.ok(
      triN.dot(avgVN) > 0.7,
      `${label}: triangle ${t / 3} winding disagrees with vertex normals (dot=${triN.dot(avgVN)})`,
    );

    const k0 = quantize(i0);
    const k1 = quantize(i1);
    const k2 = quantize(i2);
    const pairs: [string, string][] = [
      [k0, k1],
      [k1, k2],
      [k2, k0],
    ];
    for (const [u, v] of pairs) {
      const key = u < v ? `${u}|${v}` : `${v}|${u}`;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
  }

  for (const [edge, count] of edgeCounts.entries()) {
    assert.equal(
      count,
      2,
      `${label}: edge ${edge} shared by ${count} triangles (expected 2 for watertight manifold)`,
    );
  }
}

describe("Engine A — Color Lock Tokens", () => {
  it("enforces strictly 4 monochrome tokens and 5 semantic accents", () => {
    assert.deepEqual(Object.keys(MONOCHROME_TOKENS), [
      "clayLight",
      "clayMid",
      "clayDark",
      "graphite",
    ]);
    assert.equal(MONOCHROME_TOKENS.clayLight, 0xf1f0ea);
    assert.equal(MONOCHROME_TOKENS.clayMid, 0xd6d4cc);
    assert.equal(MONOCHROME_TOKENS.clayDark, 0x9b9991);
    assert.equal(MONOCHROME_TOKENS.graphite, 0x4b4e54);

    assert.deepEqual(Object.keys(ACCENT_TOKENS), [
      "orange",
      "cobalt",
      "ember",
      "teal",
      "gold",
    ]);
    assert.equal(ACCENT_TOKENS.orange, 0xe05a1e);
    assert.equal(ACCENT_TOKENS.cobalt, 0x2563eb);
    assert.equal(ACCENT_TOKENS.ember, 0xef4444);
    assert.equal(ACCENT_TOKENS.teal, 0x0d9488);
    assert.equal(ACCENT_TOKENS.gold, 0xd69624);
  });
});

describe("Engine A — cutawayCylinder", () => {
  it("builds watertight indexed BufferGeometry for straight cutaway cylinder", () => {
    const geo = buildCutawayCylinderGeometry({
      length: 3.2,
      rOuter: 1.4,
      rInner: 1.22,
      openDeg: 135,
      segments: 32,
    });
    assertGeometryClean(geo, "cutawayCylinder-straight");
    assertWatertightAndOutward(geo, "cutawayCylinder-straight");
  });

  it("builds watertight indexed BufferGeometry for tapered cutaway cone", () => {
    const geo = buildCutawayCylinderGeometry({
      length: 2.6,
      rOuter: 1.45,
      rInner: 1.25,
      rOuterEnd: 0.92,
      rInnerEnd: 0.74,
      openDeg: 120,
      x0: 0.4,
      segments: 36,
    });
    assertGeometryClean(geo, "cutawayCylinder-tapered");
    assertWatertightAndOutward(geo, "cutawayCylinder-tapered");
  });

  it("builds watertight indexed BufferGeometry for closed 360° hollow cylinder", () => {
    const geo = buildCutawayCylinderGeometry({
      length: 1.8,
      rOuter: 1.1,
      rInner: 0.85,
      openDeg: 0,
      segments: 24,
    });
    assertGeometryClean(geo, "cutawayCylinder-closed");
    assertWatertightAndOutward(geo, "cutawayCylinder-closed");
  });

  it("attaches crisp architectural EdgesGeometry contour lines", () => {
    const group = cutawayCylinder({
      length: 2.4,
      rOuter: 1.2,
      rInner: 1.0,
      openDeg: 135,
    });
    assertGroupMeshesClean(group, "cutawayCylinder");
    const shell = group.userData.shellMesh as THREE.Mesh;
    assert.ok(shell instanceof THREE.Mesh);
    const edgeChild = shell.children.find(
      (c) => c instanceof THREE.LineSegments && c.userData.isArchitecturalEdge,
    );
    assert.ok(edgeChild, "cutawayCylinder shell must have architectural edge lines");
  });

  it("supports axis: 'y' and axis: 'z' with watertight outward geometry oriented along the chosen axis", () => {
    const geoY = buildCutawayCylinderGeometry({
      length: 3.0,
      rOuter: 1.0,
      rInner: 0.82,
      openDeg: 132,
      axis: "y",
      segments: 32,
    });
    assertGeometryClean(geoY, "cutawayCylinder-axisY");
    assertWatertightAndOutward(geoY, "cutawayCylinder-axisY");
    const boxY = geoY.boundingBox!;
    const sizeY = new THREE.Vector3();
    boxY.getSize(sizeY);
    assert.ok(Math.abs(sizeY.y - 3.0) < 1e-3, `expected Y length ~3.0, got ${sizeY.y}`);
    assert.ok(sizeY.x <= 2.01 && sizeY.z <= 2.01);

    const cylY = cutawayCylinder({ length: 2.4, rOuter: 0.9, rInner: 0.72, axis: "y" });
    assertGroupMeshesClean(cylY, "cutawayCylinder-group-axisY");

    const geoZ = buildCutawayCylinderGeometry({
      length: 2.6,
      rOuter: 0.8,
      rInner: 0.64,
      openDeg: 120,
      axis: "z",
      segments: 28,
    });
    assertGeometryClean(geoZ, "cutawayCylinder-axisZ");
    assertWatertightAndOutward(geoZ, "cutawayCylinder-axisZ");
    const sizeZ = new THREE.Vector3();
    geoZ.boundingBox!.getSize(sizeZ);
    assert.ok(Math.abs(sizeZ.z - 2.6) < 1e-3, `expected Z length ~2.6, got ${sizeZ.z}`);
  });
});

describe("Engine A — bladeRing", () => {
  it("creates exact blade count + hub + optional spinner cone with zero NaN", () => {
    const fanWithSpinner = bladeRing({
      rHub: 0.36,
      rTip: 1.28,
      blades: 18,
      twistDeg: 34,
      noseLen: 0.55,
      x: -2.0,
    });

    assert.equal(fanWithSpinner.position.x, -2.0);
    const bladeMeshes = fanWithSpinner.userData.bladeMeshes as THREE.Mesh[];
    assert.equal(bladeMeshes.length, 18);
    assert.ok(fanWithSpinner.userData.hubMesh instanceof THREE.Mesh);
    assert.ok(fanWithSpinner.userData.spinnerMesh instanceof THREE.Mesh);
    assertGroupMeshesClean(fanWithSpinner, "bladeRing-with-spinner");

    const compressorStage = bladeRing({
      rHub: 0.32,
      rTip: 0.72,
      blades: 12,
      x: -0.4,
    });
    assert.equal((compressorStage.userData.bladeMeshes as THREE.Mesh[]).length, 12);
    assert.equal(compressorStage.userData.spinnerMesh, null);
    assertGroupMeshesClean(compressorStage, "bladeRing-no-spinner");
  });
});

describe("Engine A — Mechanical & Studio Primitives", () => {
  it("constructs combustorRing with liners, cans, and flameMeshes", () => {
    const combustor = combustorRing({
      rInner: 0.42,
      rOuter: 0.86,
      length: 1.1,
      cans: 8,
      x: 0.6,
    });
    assert.equal(combustor.position.x, 0.6);
    const flames = combustor.userData.flameMeshes as THREE.Mesh[];
    assert.equal(flames.length, 8);
    for (const flame of flames) {
      assert.ok(flame instanceof THREE.Mesh);
      assert.equal(flame.userData.isFlame, true);
    }
    assertGroupMeshesClean(combustor, "combustorRing");
  });

  it("constructs shaft, pipe, spring, gear, and baseMount cleanly", () => {
    const s = shaft({ length: 4.4, r: 0.14, x0: -2.1 });
    assertGroupMeshesClean(s, "shaft");

    const p = pipe({
      points: [
        [-1.2, 0.9, 0.2],
        [-0.2, 1.15, 0.4],
        [0.9, 0.85, 0.15],
      ],
      r: 0.055,
    });
    assertGroupMeshesClean(p, "pipe");

    const sp = spring({ r: 0.25, length: 1.4, turns: 6, axis: "x" });
    assertGroupMeshesClean(sp, "spring");

    const g = gear({ teeth: 16, module: 0.08, thickness: 0.22, boreR: 0.2, axis: "x" });
    assertGroupMeshesClean(g, "gear");

    const mount = baseMount({ y: -1.8, radius: 5.5 });
    assertGroupMeshesClean(mount, "baseMount");
    assert.ok(mount.userData.shadowMaterial instanceof THREE.ShadowMaterial);
    assert.ok(mount.userData.ringMaterial instanceof THREE.LineBasicMaterial);
  });

  it("attaches architectural edges to arbitrary custom meshes via addArchitecturalEdges", () => {
    const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    const edges = addArchitecturalEdges(box, 18);
    assert.ok(edges instanceof THREE.LineSegments);
    assert.equal(edges.parent, box);
    assert.equal(edges.userData.isArchitecturalEdge, true);
  });
});

describe("Engine A — flowRibbon", () => {
  it("constructs streamlines and advances instanced particle matrices cleanly on update", () => {
    const ribbon = flowRibbon({
      curves: [
        [
          [-2.8, 0.95, 0.1],
          [-1.0, 1.05, 0.15],
          [1.2, 0.95, 0.1],
          [3.0, 0.8, 0.05],
        ],
        [
          [-2.8, -0.95, 0.1],
          [-1.0, -1.05, 0.15],
          [1.2, -0.95, 0.1],
          [3.0, -0.8, 0.05],
        ],
      ],
      radius: 0.032,
      color: "cobalt",
      speed: 0.6,
      particleCount: 20,
      opacity: 0.3,
    });

    assertGroupMeshesClean(ribbon.group, "flowRibbon");
    const instanced = ribbon.group.userData.instancedMesh as THREE.InstancedMesh;
    assert.ok(instanced instanceof THREE.InstancedMesh);
    assert.equal(instanced.count, 20);

    const before = new THREE.Matrix4();
    const after = new THREE.Matrix4();
    instanced.getMatrixAt(0, before);

    ribbon.update(0.016, {
      speedScale: 2,
      opacityScale: 0.85,
      radiusScale: 1.15,
      colorHex: ACCENT_TOKENS.orange,
    });

    instanced.getMatrixAt(0, after);
    assert.notDeepEqual(
      Array.from(before.elements),
      Array.from(after.elements),
      "instanced particle matrix must advance after update(0.016)",
    );

    // Every instanced particle matrix must be finite and non-zero
    const m = new THREE.Matrix4();
    for (let i = 0; i < instanced.count; i++) {
      instanced.getMatrixAt(i, m);
      for (const v of m.elements) {
        assert.ok(Number.isFinite(v), `particle ${i} matrix has non-finite value`);
      }
      assert.ok(m.determinant() > 1e-12, `particle ${i} matrix must be non-degenerate`);
    }
  });
});

describe("Engine A — Fluid, Glass & Aerosol Primitives", () => {
  it("glassVessel constructs watertight cutaway geometry with architectural edges and zero NaN", () => {
    const geo = buildGlassVesselGeometry({
      y0: -2.35,
      height: 1.55,
      rOuter: 1.08,
      rInner: 0.94,
      neckHeight: 0.42,
      neckROuter: 0.42,
      neckRInner: 0.3,
      openDeg: 132,
      segments: 32,
    });
    assertGeometryClean(geo, "glassVessel-bottle");
    assertWatertightAndOutward(geo, "glassVessel-bottle");

    const vessel = glassVessel({
      y0: -2.35,
      height: 1.55,
      rOuter: 1.08,
      rInner: 0.94,
      neckHeight: 0.42,
      neckROuter: 0.42,
      neckRInner: 0.3,
      openDeg: 132,
      opacity: 0.32,
    });
    assertGroupMeshesClean(vessel, "glassVessel");
    const shell = vessel.userData.shellMesh as THREE.Mesh;
    assert.ok(shell instanceof THREE.Mesh);
    assert.equal(shell.userData.isGlass, true);
    const edgeChild = shell.children.find(
      (c) => c instanceof THREE.LineSegments && c.userData.isArchitecturalEdge,
    );
    assert.ok(edgeChild, "glassVessel shell must have architectural edge lines");

    const horiz = glassVessel({
      height: 1.2,
      rOuter: 0.6,
      rInner: 0.5,
      axis: "x",
    });
    assertGroupMeshesClean(horiz, "glassVessel-axisX");
  });

  it("liquidVolume constructs watertight cutaway liquid solid and meniscus with zero NaN", () => {
    const geo = buildLiquidVolumeGeometry({
      y0: -2.2,
      height: 0.96,
      radius: 0.91,
      openDeg: 132,
      segments: 32,
    });
    assertGeometryClean(geo, "liquidVolume-solid");
    assertWatertightAndOutward(geo, "liquidVolume-solid");

    const liq = liquidVolume({
      y0: -2.2,
      height: 0.96,
      radius: 0.91,
      openDeg: 132,
      color: "gold",
      opacity: 0.78,
    });
    assertGroupMeshesClean(liq, "liquidVolume");
    const liquidMesh = liq.userData.liquidMesh as THREE.Mesh;
    assert.ok(liquidMesh instanceof THREE.Mesh);
    assert.equal(liquidMesh.userData.isLiquid, true);
    assert.ok(liq.userData.meniscusMesh instanceof THREE.Mesh);
  });

  it("pistonPlunger slides head/rod cleanly via setStroke() and compresses spring", () => {
    const plunger = pistonPlunger({
      r: 0.45,
      headLength: 0.28,
      rodLength: 0.85,
      springTurns: 6,
      axis: "x",
      tone: "clayDark",
      rodTone: "graphite",
    });
    assertGroupMeshesClean(plunger.group, "pistonPlunger-x");

    const moving = plunger.group.userData.movingGroup as THREE.Group;
    const springObj = plunger.group.userData.springGroup as THREE.Group;
    assert.equal(moving.position.x, 0);
    assert.equal(springObj.scale.x, 1);

    plunger.setStroke(0.24);
    assert.equal(moving.position.x, 0.24);
    assert.ok(
      springObj.scale.x < 0.9 && springObj.scale.x > 0.2,
      `expected spring to compress cleanly, got scale.x=${springObj.scale.x}`,
    );

    plunger.setStroke(0);
    assert.equal(moving.position.x, 0);
    assert.ok(Math.abs(springObj.scale.x - 1) < 1e-6);

    const vertPlunger = pistonPlunger({ r: 0.32, axis: "y" });
    assertGroupMeshesClean(vertPlunger.group, "pistonPlunger-y");

    const icPiston = pistonPlunger({
      r: 0.42,
      headLength: 0.32,
      rodLength: 1.1,
      axis: "y",
      withSpring: false,
    });
    assertGroupMeshesClean(icPiston.group, "pistonPlunger-noSpring");
    assert.equal(icPiston.group.userData.springGroup, null);
    assert.equal(icPiston.group.getObjectByName("pistonPlunger_spring"), undefined);
    assert.ok(icPiston.group.getObjectByName("pistonPlunger_wristPin"));
    icPiston.setStroke(-0.4);
    assert.equal((icPiston.group.userData.movingGroup as THREE.Group).position.x, -0.4);
  });

  it("boxPlate constructs crisp architectural plate with edges and exact dimensions", () => {
    const plate = boxPlate({ w: 2.4, h: 0.3, d: 1.6, tone: "clayDark" });
    assertGroupMeshesClean(plate, "boxPlate");
    const mesh = plate.userData.plateMesh as THREE.Mesh;
    assert.ok(mesh instanceof THREE.Mesh);
    const edgeChild = mesh.children.find(
      (c) => c instanceof THREE.LineSegments && c.userData.isArchitecturalEdge,
    );
    assert.ok(edgeChild, "boxPlate must attach architectural edges");
    mesh.geometry.computeBoundingBox();
    const size = new THREE.Vector3();
    mesh.geometry.boundingBox!.getSize(size);
    assert.ok(Math.abs(size.x - 2.4) < 1e-4);
    assert.ok(Math.abs(size.y - 0.3) < 1e-4);
    assert.ok(Math.abs(size.z - 1.6) < 1e-4);
  });

  it("gasVolume dynamically updates height, color, and opacity with isGas flag", () => {
    const gas = gasVolume({
      height: 1.2,
      radius: 0.78,
      y0: 0.2,
      openDeg: 132,
      color: "cobalt",
      opacity: 0.55,
    });
    assertGroupMeshesClean(gas.group, "gasVolume");
    assert.equal(gas.group.userData.isGas, true);

    const mesh = gas.group.userData.gasMesh as THREE.Mesh;
    const scaleGroup = gas.group.userData.scaleGroup as THREE.Group;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    assert.equal(mat.userData.isGas, true);
    assert.equal(scaleGroup.position.y, 0.2);
    assert.equal(scaleGroup.scale.y, 1.2);
    assert.equal(mat.color.getHex(), ACCENT_TOKENS.cobalt);

    gas.setHeight(0.35);
    assert.equal(scaleGroup.scale.y, 0.35);

    gas.setColor("ember");
    assert.equal(mat.color.getHex(), ACCENT_TOKENS.ember);
    assert.equal(mat.emissive.getHex(), ACCENT_TOKENS.ember);

    gas.setColor(0xff5500);
    assert.equal(mat.color.getHex(), 0xff5500);

    gas.setOpacity(0.82);
    assert.equal(mat.opacity, 0.82);
    assert.equal(mat.userData.baseOpacity, 0.82);
  });

  it("projectObjectAnchor tracks moved part.object.position accurately", () => {
    const root = new THREE.Group();
    const piston = new THREE.Group();
    piston.position.set(0, 0, 0);
    root.add(piston);

    const camera = new THREE.OrthographicCamera(-5, 5, 5, -5, -50, 50);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();

    const anchor = new THREE.Vector3(0, 0.5, 0);
    const before = projectObjectAnchor(piston, anchor, camera, 1000, 1000);
    assert.equal(before.visible, true);
    assert.ok(Math.abs(before.x - 500) < 1e-3);
    assert.ok(Math.abs(before.y - 450) < 1e-3, `expected y=450, got ${before.y}`);

    // Move the part upward by +2.0 units -> projected screen Y must shift upward by 200px!
    piston.position.set(0, 2.0, 0);
    const after = projectObjectAnchor(piston, anchor, camera, 1000, 1000);
    assert.equal(after.visible, true);
    assert.ok(Math.abs(after.x - 500) < 1e-3);
    assert.ok(Math.abs(after.y - 250) < 1e-3, `expected y=250 after moving part +2Y, got ${after.y}`);
  });

  it("mistCone builds InstancedMesh with exact count and advances matrices cleanly with zero NaN", () => {
    const mist = mistCone({
      origin: [1.52, 0.58, 0],
      length: 2.35,
      startRadius: 0.08,
      endRadius: 0.92,
      count: 110,
      color: "orange",
      speed: 0.95,
      dropletRadius: 0.044,
    });
    assertGroupMeshesClean(mist.group, "mistCone");

    const instanced = mist.group.userData.instancedMesh as THREE.InstancedMesh;
    assert.ok(instanced instanceof THREE.InstancedMesh);
    assert.equal(instanced.count, 110);

    const before = new THREE.Matrix4();
    const after = new THREE.Matrix4();
    instanced.getMatrixAt(0, before);

    mist.update(0.016, {
      speedScale: 1.25,
      dropletScale: 0.65,
      spreadScale: 1.15,
      opacityScale: 0.92,
      gravitySag: 0.12,
      colorHex: ACCENT_TOKENS.teal,
    });

    instanced.getMatrixAt(0, after);
    assert.notDeepEqual(
      Array.from(before.elements),
      Array.from(after.elements),
      "mistCone droplet matrix must advance after update(0.016)",
    );

    const m = new THREE.Matrix4();
    for (let i = 0; i < instanced.count; i++) {
      instanced.getMatrixAt(i, m);
      for (const v of m.elements) {
        assert.ok(Number.isFinite(v), `mist droplet ${i} matrix has non-finite value`);
      }
      assert.ok(m.determinant() > 1e-12, `mist droplet ${i} matrix must be non-degenerate`);
    }
  });

  it("airVolume builds seamless fBM mist shells and advances Gaussian vapor puffs cleanly", () => {
    const air = airVolume({
      x0: -3.2,
      length: 6.4,
      rInner: 0.9,
      rOuter: 1.5,
      rInnerEnd: 0.75,
      rOuterEnd: 1.2,
      color: "cobalt",
      puffCount: 64,
    });
    assertGroupMeshesClean(air.group, "airVolume");
    assert.equal(air.group.userData.isAirVolume, true);

    const shells = air.group.userData.shellMaterials as THREE.ShaderMaterial[];
    assert.equal(shells.length, 3);
    const points = air.group.userData.points as THREE.Points;
    assert.ok(points instanceof THREE.Points);
    const posAttr = points.geometry.getAttribute("position") as THREE.BufferAttribute;
    assert.equal(posAttr.count, 64);

    const beforeX = posAttr.getX(0);
    air.update(0.05, { speedScale: 1.4, opacityScale: 0.9, darkMode: true });
    const afterX = posAttr.getX(0);
    assert.notEqual(beforeX, afterX, "airVolume vapor puff positions must advance on update");
    assert.equal((shells[0]!.uniforms.uDarkMode as { value: number }).value, 1);
    for (let i = 0; i < posAttr.count; i++) {
      assert.ok(Number.isFinite(posAttr.getX(i)) && Number.isFinite(posAttr.getY(i)) && Number.isFinite(posAttr.getZ(i)));
    }
  });

  it("jetPlume builds volumetric exhaust cones and advances kinetic ember streaks cleanly", () => {
    const jet = jetPlume({
      x0: 1.2,
      length: 2.8,
      rStart: 0.5,
      rEnd: 0.28,
      sparkCount: 32,
      machDiamonds: 4.5,
    });
    assertGroupMeshesClean(jet.group, "jetPlume");
    assert.equal(jet.group.userData.isJetPlume, true);

    const sparks = jet.group.userData.sparksMesh as THREE.InstancedMesh;
    assert.ok(sparks instanceof THREE.InstancedMesh);
    assert.equal(sparks.count, 32);

    const before = new THREE.Matrix4();
    const after = new THREE.Matrix4();
    sparks.getMatrixAt(0, before);

    jet.update(0.03, { speedScale: 1.6, intensity: 1.35, lengthScale: 1.15, darkMode: true });
    sparks.getMatrixAt(0, after);
    assert.notDeepEqual(Array.from(before.elements), Array.from(after.elements));

    const m = new THREE.Matrix4();
    for (let i = 0; i < sparks.count; i++) {
      sparks.getMatrixAt(i, m);
      for (const v of m.elements) {
        assert.ok(Number.isFinite(v), `jetPlume spark ${i} matrix has non-finite value`);
      }
      assert.ok(m.determinant() > 1e-12, `jetPlume spark ${i} matrix must be non-degenerate`);
    }
  });
});


// ---- Settle signal (rp1-home#3595 Task 1) -------------------------------------------------------------

/** A DOM element just real enough for OrbitControls to attach to (tests run without a DOM). */
function fakeElement(): HTMLElement {
  const noop = (): void => {};
  return {
    style: {},
    clientHeight: 900,
    addEventListener: noop,
    removeEventListener: noop,
    ownerDocument: { addEventListener: noop, removeEventListener: noop },
  } as unknown as HTMLElement;
}

/** The stage's camera rig at a band size, with its real OrbitControls and polar limits. */
function stageCamera(width: number, height: number, frustum = 7.5) {
  const aspect = width / height;
  const camera = new THREE.OrthographicCamera(
    (-frustum * aspect) / 2, (frustum * aspect) / 2, frustum / 2, -frustum / 2, -50, 120,
  );
  const controls = new OrbitControls(camera, fakeElement());
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.88;
  controls.minPolarAngle = Math.PI * 0.06;
  camera.position.set(8.5, 4.8, 9.2);
  controls.target.set(0, 0, 0);
  camera.updateProjectionMatrix();
  controls.update();
  return { camera, controls, width, height };
}

function poseOf(camera: THREE.OrthographicCamera, controls: OrbitControls): CameraPose {
  return { position: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom };
}

/** Run the stage camera frame by frame until it reports settled; returns the frames it took. */
function framesToSettle(
  rig: ReturnType<typeof stageCamera>,
  move: CameraTransition,
  dt: number,
  maxFrames: number,
): { frames: number; transition: CameraTransition | null } {
  let transition: CameraTransition | null = move;
  let prev: CameraPose | null = null;
  let stable = 0;
  for (let frame = 1; frame <= maxFrames; frame++) {
    transition = advanceCamera(rig.camera, rig.controls, transition, dt);
    const pose = poseOf(rig.camera, rig.controls);
    const motion = prev
      ? cameraMotionPx(prev, pose, {
          widthPx: rig.width,
          heightPx: rig.height,
          viewHeight: rig.camera.top - rig.camera.bottom,
        })
      : Number.POSITIVE_INFINITY;
    prev = pose;
    stable = nextStableFrames(stable, motion, true);
    if (stable >= SETTLE_STABLE_FRAMES) return { frames: frame, transition };
  }
  return { frames: Number.POSITIVE_INFINITY, transition };
}

describe("Engine A — settle signal (rp1-home#3595)", () => {
  it("clamps the frame time and eases the camera the same share per frame below 10 fps", () => {
    assert.equal(clampFrameDt(0.5), 0.1);
    assert.equal(clampFrameDt(-1), 0);
    assert.equal(clampFrameDt(Number.NaN), 0.016);
    // Below 10 fps every frame covers 47.8% of the remaining distance (keeps 52.2%), whatever the wall time.
    assert.ok(Math.abs(cameraEase(0.1) - 0.478) < 1e-3);
    assert.equal(cameraEase(3.3), cameraEase(0.1));
  });

  it("measures motion in screen pixels: a move, a zoom, and non-finite input", () => {
    const view = { widthPx: 1440, heightPx: 900, viewHeight: 7.5 };
    const a: CameraPose = { position: { x: 0, y: 0, z: 10 }, target: { x: 0, y: 0, z: 0 }, zoom: 1 };
    // 0.01 world units at 120 px per unit is 1.2 px.
    const moved: CameraPose = { ...a, target: { x: 0.01, y: 0, z: 0 } };
    assert.ok(Math.abs(cameraMotionPx(a, moved, view) - 1.2) < 1e-9);
    // A 0.1% zoom change moves the band's corner by half its diagonal times 0.001.
    const zoomed: CameraPose = { ...a, zoom: 1.001 };
    const corner = 0.5 * Math.hypot(1440, 900);
    assert.ok(Math.abs(cameraMotionPx(a, zoomed, view) - (corner * 0.001) / 1.001) < 1e-9);
    assert.equal(cameraMotionPx(a, a, view), 0);
    const broken: CameraPose = { ...a, zoom: Number.NaN };
    assert.equal(cameraMotionPx(a, broken, view), Number.POSITIVE_INFINITY);
  });

  it("settles a preset move within the gate's frame budget, at a slow and a fast frame rate", () => {
    const side: CameraTransition = {
      targetPos: new THREE.Vector3(0, 0.7, 12.5),
      targetLookAt: new THREE.Vector3(0, 0, 0),
      targetZoom: 1.05,
    };
    const slow = framesToSettle(stageCamera(1440, 900), side, 0.1, 400);
    assert.ok(slow.frames > 5 && slow.frames <= 40, `0.1 s frames: settled in ${slow.frames}`);
    assert.equal(slow.transition, null, "the transition finishes for a preset inside the clamp");
    const fast = framesToSettle(stageCamera(1440, 900), side, 1 / 60, 400);
    assert.ok(Number.isFinite(fast.frames), "60 fps settles too");
  });

  it("settles a preset past the polar clamp, whose transition never finishes", () => {
    // Straight above the target: polar angle 0, under the 0.06·π minimum the controls enforce.
    const overhead: CameraTransition = {
      targetPos: new THREE.Vector3(0, 12.5, 0.001),
      targetLookAt: new THREE.Vector3(0, 0, 0),
      targetZoom: 1,
    };
    const rig = stageCamera(393, 583);
    const run = framesToSettle(rig, overhead, 0.1, 400);
    assert.notEqual(run.transition, null, "the clamp keeps the transition alive");
    assert.ok(run.frames <= 40, `settled in ${run.frames} frames although the transition is still set`);
    const polar = new THREE.Spherical().setFromVector3(rig.camera.position.clone().sub(rig.controls.target));
    assert.ok(polar.phi >= Math.PI * 0.06 - 1e-9, "the camera rests on the clamp");
  });

  it("is not settled while a fade runs, and settles two frames after it arrives", () => {
    let stable = 0;
    let reveal = 0;
    const ease = 1 - Math.exp(-0.1 * 8.5);
    let firstRestFrame = -1;
    let settledFrame = -1;
    for (let frame = 1; frame <= 60 && settledFrame < 0; frame++) {
      reveal += (1 - reveal) * ease;
      if (Math.abs(1 - reveal) < 0.004) reveal = 1;
      const atRest = weightAtRest(reveal, 1);
      if (atRest && firstRestFrame < 0) firstRestFrame = frame;
      stable = nextStableFrames(stable, 0, atRest);
      if (!atRest) assert.equal(stable, 0, `frame ${frame}: a running fade is never settled`);
      if (stable >= SETTLE_STABLE_FRAMES) settledFrame = frame;
    }
    assert.ok(firstRestFrame > 1);
    assert.equal(settledFrame, firstRestFrame + SETTLE_STABLE_FRAMES - 1);
    // Motion at or over a quarter pixel resets the count even when every fade has arrived.
    assert.equal(nextStableFrames(5, SETTLE_MOTION_PX, true), 0);
    assert.equal(nextStableFrames(5, SETTLE_MOTION_PX / 2, true), 6);
  });
});

describe("Engine A — upright fit (rp1-home#3595, M-D1)", () => {
  const today = (fs: number, aspect: number) => ({
    left: (-fs * aspect) / 2, right: (fs * aspect) / 2, top: fs / 2, bottom: -fs / 2,
  });
  const close = (a: Record<string, number>, b: Record<string, number>, tol = 1e-12) => {
    for (const k of ["left", "right", "top", "bottom"]) assert.ok(Math.abs(a[k]! - b[k]!) < tol, `${k}: ${a[k]} vs ${b[k]}`);
  };

  it("keeps today's extents on the desktop bands and on a sideways phone", () => {
    assert.equal(DESIGN_ASPECT, 1.6);
    for (const fs of [7.5, 6.4, 5.6]) {
      close(cameraExtents(fs, 1440 / 900), today(fs, 1440 / 900));
      close(cameraExtents(fs, 1280 / 800), today(fs, 1280 / 800));
      close(cameraExtents(fs, 852 / 393), today(fs, 852 / 393));
    }
  });

  it("keeps the desktop width on an upright phone band, growing the height instead", () => {
    const fs = 6.4;
    const e = cameraExtents(fs, 393 / 583);
    assert.ok(Math.abs(e.right - e.left - fs * 1.6) < 1e-12, "width is frustumSize x 1.6");
    assert.ok(Math.abs((e.right - e.left) / (e.top - e.bottom) - 393 / 583) < 1e-12, "the band's own shape");
    assert.ok(e.top - e.bottom > fs, "taller than the desktop view");
  });

  it("is continuous at the design aspect and honours a lesson's own design aspect", () => {
    const fs = 7.5;
    close(cameraExtents(fs, 1.6 - 1e-12), cameraExtents(fs, 1.6), 1e-9);
    const own = cameraExtents(fs, 1.0, 2.0);
    assert.ok(Math.abs(own.right - own.left - fs * 2.0) < 1e-12);
  });
});

describe("Engine A — palette from the theme (rp1-home#3595, M-D2)", () => {
  const withTheme = <T,>(engineA: unknown, fn: () => T): T => {
    const g = globalThis as { STUDIO_THEME?: unknown };
    const saved = g.STUDIO_THEME;
    g.STUDIO_THEME = engineA === undefined ? undefined : { schemes: ["light", "dark"], engineA };
    try {
      return fn();
    } finally {
      g.STUDIO_THEME = saved;
    }
  };

  it("keeps today's colours with no theme, and never changes the exported tokens", () => {
    const before = { ...MONOCHROME_TOKENS, ...ACCENT_TOKENS };
    withTheme(undefined, () => {
      const light = paletteForA("light");
      for (const k of ENGINE_A_SHARED_KEYS) assert.equal(light[k], parseInt(ENGINE_A_BUILTIN.shared[k].slice(1), 16), k);
      for (const k of ENGINE_A_SCHEME_KEYS) assert.equal(light[k], parseInt(ENGINE_A_BUILTIN.light[k].slice(1), 16), k);
      assert.equal(paletteForA("dark").background, 0x111317);
      assert.equal(toneColour("clayLight"), 0xf1f0ea);
      assert.equal(accentColour("cobalt"), 0x2563eb);
    });
    withTheme({ shared: { cobalt: "#123456" } }, () => assert.equal(accentColour("cobalt"), 0x123456));
    assert.deepEqual({ ...MONOCHROME_TOKENS, ...ACCENT_TOKENS }, before);
    assert.equal(ENGINE_A_BUILTIN.shared.cobalt, "#2563eb", "the built-in export is never mutated");
  });

  it("merges a theme's engineA over the built-ins and publishes the resolved palette", () => {
    withTheme({ shared: { clayLight: "#AABBCC" }, light: { background: "#010203" }, dark: { background: "#040506" } }, () => {
      assert.equal(toneColour("clayLight"), 0xaabbcc);
      assert.equal(paletteForA("light").background, 0x010203);
      assert.equal(paletteForA("dark").background, 0x040506);
      assert.equal(paletteForA("light").clayMid, 0xd6d4cc, "an unset key keeps its built-in value");
      const published = (globalThis as { __STUDIO_ENGINE_A_PALETTE?: { shared: Record<string, string> } }).__STUDIO_ENGINE_A_PALETTE;
      assert.equal(published?.shared.clayLight, "#aabbcc");
      assert.equal(resolvedPaletteA().shared.clayLight, "#aabbcc");
    });
  });

  it("resolves a one-scheme theme's set under both schemes", () => {
    const one = { ...ENGINE_A_BUILTIN.dark, background: "#222222" };
    const r = resolveEngineAPalette({ shared: {}, light: one, dark: one });
    assert.equal(r.light.background, "#222222");
    assert.deepEqual(r.light, r.dark);
  });

  it("ignores a malformed value or key instead of drawing black", () => {
    const r = resolveEngineAPalette({ shared: { gold: "rgba(1,2,3,0.5)", cobalt: 7, chrome: "#ffffff" }, light: "x" });
    assert.equal(r.shared.gold, ENGINE_A_BUILTIN.shared.gold);
    assert.equal(r.shared.cobalt, ENGINE_A_BUILTIN.shared.cobalt);
    assert.equal("chrome" in r.shared, false);
    assert.deepEqual(r.light, { ...ENGINE_A_BUILTIN.light });
  });

  it("derives the meniscus exactly as three.js lifts a colour toward white", () => {
    for (const hex of ["#2563eb", "#0d9488", "#f1f0ea", "#000000", "#7dd3fc"]) {
      const viaThree = `#${new THREE.Color(parseInt(hex.slice(1), 16)).lerp(new THREE.Color(0xffffff), 0.45).getHexString()}`;
      assert.equal(liftTowardWhite(hex, 0.45), viaThree, hex);
    }
  });

  it("leaves no colour literal in the engine: no 0x or # colour, no GLSL vec3 colour constant", () => {
    const src = readFileSync(fileURLToPath(new URL("./engine-a.ts", import.meta.url)), "utf8");
    const code = src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    assert.deepEqual(code.match(/0x[0-9a-fA-F]{6}\b/g) ?? [], []);
    assert.deepEqual(code.match(/["'`]#[0-9a-fA-F]{6}["'`]/g) ?? [], []);
    // A colour constant in GLSL is a vec3 of three float literals assigned to a colour, or a mix toward one.
    assert.deepEqual(code.match(/vec3\s+c[A-Z]\w*\s*=\s*vec3\(/g) ?? [], []);
    assert.deepEqual(code.match(/mix\(\s*\w+\s*,\s*vec3\(\s*[0-9.]+\s*\)/g) ?? [], []);
  });
});

describe("Engine A — the colour registry and the helpers for lessons (rp1-home#3595, ER-D1)", () => {
  it("registers what the engine builds, and nothing a lesson builds itself", () => {
    assert.deepEqual(colourRecordOf(createClayMaterial("clayMid")), { role: "tone clayMid", base: "#d6d4cc" });
    assert.equal(colourRecordOf(new THREE.MeshStandardMaterial({ color: 0x2563eb })), undefined);
  });

  it("gives a lesson a registered material in a theme colour, and a lifted one with its rule", () => {
    const plain = themedMaterial({ accent: "cobalt" }, { roughness: 0.4, emissive: { accent: "cobalt" } });
    assert.deepEqual(colourRecordOf(plain), { role: "accent cobalt", base: "#2563eb" });
    assert.equal(plain.roughness, 0.4);
    assert.equal(plain.emissive.getHex(), 0x2563eb);
    const lifted = themedMaterial({ accent: "cobalt", lift: 0.3 });
    const rec = colourRecordOf(lifted)!;
    assert.deepEqual(rec.rule, { name: "lift", from: ["#2563eb"], amount: 0.3 });
    assert.equal(`#${lifted.color.getHexString()}`, liftTowardWhite("#2563eb", 0.3));
    assert.equal(rec.base, liftTowardWhite("#2563eb", 0.3));
    assert.throws(() => themedColour({ accent: "cobalt", lift: 1 }), /lift must be between 0 and 1/);
  });

  it("follows the page theme", () => {
    const g = globalThis as { STUDIO_THEME?: unknown };
    const saved = g.STUDIO_THEME;
    g.STUDIO_THEME = { schemes: ["light"], engineA: { shared: { teal: "#00ffaa" } } };
    try {
      assert.equal(themedColour({ accent: "teal" }), 0x00ffaa);
      assert.equal(colourRecordOf(registeredUniform({ accent: "teal" }))?.base, "#00ffaa");
    } finally {
      g.STUDIO_THEME = saved;
    }
  });

  it("vets a lesson shader: colours as registered uniforms pass, a colour literal in GLSL does not", () => {
    const clean = lessonShader({
      uniforms: { uCore: { value: registeredUniform({ key: "plumeCore" }) } },
      vertexShader: "void main() { gl_Position = vec4(position + vec3(0.11, 0.17, 0.23), 1.0); }",
      fragmentShader: "uniform vec3 uCore; void main() { vec3 col = mix(uCore, uCore * 0.5, 0.3); gl_FragColor = vec4(col, 1.0); }",
    });
    assert.equal(shaderStatusOf(clean), "vetted");
    for (const frag of [
      "void main() { vec3 core = vec3(1.0, 0.95, 0.82); gl_FragColor = vec4(core, 1.0); }",
      "void main() { gl_FragColor = vec4(1.0, 0.5, 0.2, 1.0); }",
      "uniform vec3 uA; void main() { vec3 c = mix(uA, vec3(1.0), 0.2); gl_FragColor = vec4(c, 1.0); }",
    ]) {
      assert.equal(shaderStatusOf(lessonShader({ vertexShader: "void main() {}", fragmentShader: frag })), "literal", frag);
    }
    assert.equal(shaderStatusOf(new THREE.ShaderMaterial({})), "unvetted");
  });
});
