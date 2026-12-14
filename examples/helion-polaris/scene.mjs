import * as THREE from "three";
import {
  addArchitecturalEdges,
  baseMount,
  boxPlate,
  createClayMaterial,
  createStudioStage,
  cutawayCylinder,
  flowRibbon,
  lessonShader,
  pipe,
  registeredUniform,
  themedBasicMaterial,
} from "../../src/studio/engine-a.ts";

/**
 * Helion Polaris — 7th-prototype pulsed FRC fusion generator, Engine A cutaway.
 *
 * VERIFIED_ARCHITECTURE (full source list in model.mjs header):
 *   - Linear machine, 19 m long (helionenergy.com/polaris), mirror-symmetric about its midplane:
 *     two FRCs are formed at OPPOSITE ENDS and fired toward the centre (helionenergy.com/technology).
 *     The symmetry is the real design, not a stylisation.
 *   - Inner chamber is hourglass-shaped: fuel is injected and turned into plasma at the WIDE ENDS,
 *     magnets accelerate the plasmas toward each other through the narrowing sections, and they
 *     collide in the fusion chamber where central compression coils squeeze them (TechCrunch
 *     2026-02-13; Helion FAQ: "compressed by central compression coils").
 *   - Polaris: 15+ T peak field, 50+ MJ capacitor bank built from thousands of in-house capacitors
 *     in racks (SciAm 2026-05-19; Helion "Capacitor racks"), cabled to the magnet groups; inductive
 *     energy recovery returns current from the magnets to the bank — "No steam cycle is required."
 *   - Canonical numbers drawn here: 19 m length (1 scene unit = 2 m), FRCs up to ~1,000,000 mph
 *     (447 km/s), 15+ T compression, 150 million °C (~13 keV) D-T fusion (Feb 2026).
 *   - Illustrative (unpublished) proportions: section diameters, coil counts, rack row placement.
 *
 * Coordinates: machine axis along X at y = AXIS_Y; west end −X, east end +X; cutaways face +Y/+Z;
 * capacitor racks stand in a row on the +Z side. Colour Lock: structure is monochrome clay; colour
 * only for plasma (orange→gold), magnetic field (cobalt), drive current (gold), returned current
 * (teal) and D-T neutrons (ember).
 */

const M2U = 0.5; // metres -> scene units
const AXIS_Y = 0.42;
const FLOOR_Y = -1.3;
const HALF = 4.75; // 9.5 m half-length
const RACK_Z = 1.6;
const RACK_TOP = FLOOR_Y + 0.8;

/** Inner radius of the hourglass vacuum chamber at scene x. */
function chamberR(x) {
  const a = Math.abs(x);
  if (a <= 0.5) return 0.2;
  if (a <= 3.4) return 0.2 + ((a - 0.5) / 2.9) * 0.22;
  return 0.46;
}

const NOISE_GLSL = /* glsl */ `
  float h3(vec3 p){ p = fract(p*0.3183099 + vec3(0.11,0.17,0.23)); p *= 17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
  float n3(vec3 x){ vec3 i=floor(x); vec3 f=fract(x); f=f*f*(3.0-2.0*f);
    return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),
               mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z); }
  float fbm(vec3 p){ float v=0.0; float a=0.55; for(int i=0;i<4;i++){ v+=a*n3(p); p=p*2.03+vec3(1.7,3.1,2.3); a*=0.5; } return v; }
`;

/** Volumetric FRC plasmoid: prolate separatrix haze + bright toroidal current ring (the "donut"). */
function makePlasmoid(themeDark) {
  const group = new THREE.Group();
  group.userData.isFlowRibbon = true; // receives Dim & Illuminate + reveal scalars from the stage
  const uniforms = {
    uTime: { value: 0 },
    uOpacity: { value: 1 },
    uHeat: { value: 0 },
    uDark: { value: themeDark ? 1 : 0 },
    // Theme colours, registered for the palette check (rp1-home#3595). The pale core was a GLSL literal; it is now the
    // palette's plume core, passed raw as the literal was.
    uColor: { value: registeredUniform({ accent: "orange" }) },
    uHot: { value: registeredUniform({ accent: "gold" }) },
    uCore: { value: registeredUniform({ key: "plumeCore" }, { raw: true }) },
  };
  const vert = /* glsl */ `
    varying vec3 vPos; varying vec3 vN;
    void main(){ vPos = position; vN = normalize(normalMatrix*normal);
      gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`;
  const frag = (ring) => /* glsl */ `
    uniform float uTime, uOpacity, uHeat, uDark; uniform vec3 uColor, uHot, uCore;
    varying vec3 vPos; varying vec3 vN;
    ${NOISE_GLSL}
    void main(){
      float facing = abs(normalize(vN).z);
      float n = fbm(vPos*${ring ? "6.0" : "4.0"} + vec3(uTime*1.6, uTime*0.7, -uTime*0.9));
      float body = ${ring ? "0.45 + 0.55*pow(facing, 0.6)" : "pow(1.0 - facing, 1.6)*0.7 + 0.06"};
      vec3 col = mix(uColor, uHot, clamp(${ring ? "0.35 + " : "0.15 + "}uHeat*0.7 + n*0.25, 0.0, 1.0));
      // luminous core: the side of the current ring facing the viewer runs hottest and palest
      vec3 core = uCore;
      col = mix(col, core, ${ring ? "0.18 + 0.42*pow(facing, 2.0)" : "0.25"} + 0.25*uHeat);
      col = mix(col, min(vec3(1.0), col*1.25 + 0.06), uDark);
      float a = body * (0.65 + 0.5*n) * uOpacity * ${ring ? "0.92" : "0.3"};
      if (a < 0.01) discard;
      gl_FragColor = vec4(col, clamp(a, 0.0, 0.9));
    }`;
  const mk = (geo, ring) =>
    new THREE.Mesh(
      geo,
      lessonShader({
        uniforms,
        vertexShader: vert,
        fragmentShader: frag(ring),
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
  const haze = mk(new THREE.SphereGeometry(1, 40, 24), false);
  const torus = new THREE.TorusGeometry(0.62, 0.2, 20, 64);
  torus.rotateY(Math.PI / 2); // toroidal current ring encircles the machine axis (X)
  const ring = mk(torus, true);
  ring.renderOrder = 2;
  haze.renderOrder = 3;
  group.add(ring, haze);
  return { group, uniforms, ring, haze };
}

function addCoil(target, x, rIn, rOut, len, tone, open) {
  target.add(
    cutawayCylinder({ x0: x - len / 2, length: len, rOuter: rOut, rInner: rIn, openDeg: open, tone, roughness: 0.6, metalness: 0.2, segments: 72, edgeThresholdDeg: 28 }),
  );
}

/** Cable attach point on the solid front-lower arc of a coil of outer radius R. */
function attach(x, R) {
  const th = (-55 * Math.PI) / 180;
  return [x, AXIS_Y + Math.sin(th) * (R + 0.01), Math.cos(th) * (R + 0.01)];
}

const CAMERA_PRESETS = {
  hero: { position: [-5.87, 4.39, 9.98], target: [-0.12, -0.61, 0.33], zoom: 0.9 },
  formation: { position: [-11.2, 3.9, 7.8], target: [-3.85, 0.25, 0.35], zoom: 1.8 },
  accelerate: { position: [-7.6, 4.3, 8.9], target: [-1.75, 0.1, 0.35], zoom: 1.32 },
  compress: { position: [-4.9, 3.6, 8.3], target: [0.05, 0.3, 0.12], zoom: 2.25 },
  fusion: { position: [-4.1, 3.5, 8.9], target: [0.15, 0.28, 0.12], zoom: 2.0 },
  recovery: { position: [-4.4, 5.9, 10.4], target: [0.1, -0.45, 0.85], zoom: 1.25 },
  sync: { position: [-5.86, 4.35, 10.01], target: [-0.16, -0.7, 0.36], zoom: 0.9 },
};

export function mount(canvas, ctx = {}) {
  let dark = ctx.theme === "dark";
  const stage = createStudioStage(canvas, {
    theme: dark ? "dark" : "light",
    frustumSize: 6.6,
    cameraPresets: CAMERA_PRESETS,
    initialCamera: "hero",
    pixelRatioCap: 2,
  });
  stage.root.add(baseMount({ y: FLOOR_Y, radius: 6.0 }));

  // 1. FRAME: floor plinth + saddle stands carrying the machine
  const frame = new THREE.Group();
  const plinth = boxPlate({ w: 10.0, h: 0.1, d: 0.8, tone: "clayMid" });
  plinth.position.set(0, FLOOR_Y + 0.05, 0);
  frame.add(plinth);
  for (const x of [-4.1, -2.3, -0.8, 0.8, 2.3, 4.1]) {
    const top = AXIS_Y - chamberR(x) - (Math.abs(x) > 3.4 ? 0.24 : 0.16);
    const h = top - (FLOOR_Y + 0.1);
    const leg = boxPlate({ w: 0.16, h, d: 0.5, tone: "clayMid" });
    leg.position.set(x, FLOOR_Y + 0.1 + h / 2, 0);
    const saddle = boxPlate({ w: 0.32, h: 0.06, d: 0.66, tone: "graphite" });
    saddle.position.set(x, top, 0);
    frame.add(leg, saddle);
  }
  stage.registerPart("frame", frame, { anchor: [0, FLOOR_Y + 0.1, 0.4], accent: "orange" });

  // 2. FORMATION SECTIONS (wide ends): formation coils + fuel-injection end flanges
  const formation = new THREE.Group();
  formation.position.y = AXIS_Y;
  for (const s of [-1, 1]) {
    formation.add(cutawayCylinder({ x0: s < 0 ? -HALF : 3.4, length: 1.35, rOuter: 0.52, rInner: 0.46, openDeg: 140, tone: "clayLight", segments: 80, edgeThresholdDeg: 28 }));
    for (const x of [3.62, 4.02, 4.42]) addCoil(formation, s * x, 0.53, 0.68, 0.22, "clayDark", 104);
    formation.add(cutawayCylinder({ x0: s < 0 ? -HALF - 0.08 : HALF, length: 0.08, rOuter: 0.6, rInner: 0.06, openDeg: 100, tone: "graphite", segments: 64 }));
    formation.add(pipe({ points: [[s * (HALF + 0.05), 0, 0], [s * (HALF + 0.3), 0, 0], [s * (HALF + 0.38), -0.2, -0.1]], r: 0.045, tone: "graphite" }));
  }
  stage.registerPart("formation", formation, { anchor: [-4.02, 0.69, 0.05], accent: "orange" });

  // 3. ACCELERATOR SECTIONS: narrowing chamber + sequenced coil arrays (the hourglass necks)
  const accelerator = new THREE.Group();
  accelerator.position.y = AXIS_Y;
  const ACC_XS = [0.78, 1.12, 1.46, 1.8, 2.14, 2.48, 2.82, 3.16];
  for (const s of [-1, 1]) {
    accelerator.add(
      cutawayCylinder(
        s < 0
          ? { x0: -3.4, length: 2.9, rOuter: 0.46, rInner: 0.42, rOuterEnd: 0.24, rInnerEnd: 0.2, openDeg: 140, tone: "clayLight", segments: 80, edgeThresholdDeg: 28 }
          : { x0: 0.5, length: 2.9, rOuter: 0.24, rInner: 0.2, rOuterEnd: 0.46, rInnerEnd: 0.42, openDeg: 140, tone: "clayLight", segments: 80, edgeThresholdDeg: 28 },
      ),
    );
    ACC_XS.forEach((x, i) => {
      const r = chamberR(x) + 0.05;
      addCoil(accelerator, s * x, r, r + 0.1, 0.12, i % 2 ? "clayMid" : "clayDark", 104);
    });
  }
  // anchor on the front-lower face of an inner accelerator coil, clear of the ring's flight path
  stage.registerPart("accelerator", accelerator, { anchor: [-1.12, AXIS_Y - 0.2, chamberR(1.12) + 0.06], accent: "gold" });

  // 4. CENTRAL COMPRESSION CHAMBER + massive compression coil stack (strongest magnets)
  const compression = new THREE.Group();
  compression.position.y = AXIS_Y;
  compression.add(cutawayCylinder({ x0: -0.5, length: 1.0, rOuter: 0.235, rInner: 0.2, openDeg: 140, tone: "clayLight", segments: 80 }));
  for (const x of [-0.36, -0.18, 0, 0.18, 0.36]) addCoil(compression, x, 0.25, 0.64, 0.15, "clayDark", 140);
  for (const x of [-0.5, 0.5]) addCoil(compression, x, 0.25, 0.68, 0.06, "graphite", 140);
  stage.registerPart("compression", compression, { anchor: [0, 0.66, 0.02], accent: "gold" });

  // 5. CAPACITOR BANK: a row of racks topped with capacitor cans, cabled to every magnet group
  const capacitors = new THREE.Group();
  const canMat = createClayMaterial("clayLight", { roughness: 0.5, metalness: 0.15 });
  const capMat = createClayMaterial("graphite", { roughness: 0.45, metalness: 0.3 });
  const canGeo = new THREE.CylinderGeometry(0.075, 0.075, 0.17, 20);
  const capGeo = new THREE.CylinderGeometry(0.03, 0.03, 0.05, 12);
  for (let i = 0; i < 11; i++) {
    const x = -4.0 + i * 0.8;
    const rack = boxPlate({ w: 0.64, h: 0.7, d: 0.46, tone: "clayMid" });
    rack.position.set(x, FLOOR_Y + 0.1 + 0.35, RACK_Z);
    capacitors.add(rack);
    for (let k = 0; k < 4; k++) {
      const cx = x - 0.16 + (k % 2) * 0.32;
      const cz = RACK_Z + (k < 2 ? -0.11 : 0.11);
      const can = new THREE.Mesh(canGeo, canMat);
      can.position.set(cx, RACK_TOP + 0.085, cz);
      const cap = new THREE.Mesh(capGeo, capMat);
      cap.position.set(cx, RACK_TOP + 0.195, cz);
      for (const m of [can, cap]) {
        m.castShadow = m.receiveShadow = true;
        addArchitecturalEdges(m, 30);
        capacitors.add(m);
      }
    }
  }
  // Cable bundles: every rack is cabled up and back to the solid front-lower arc of a coil group
  const acc = (x) => chamberR(Math.abs(x)) + 0.15;
  const coilTargets = [
    [-4.0, -4.02, 0.68], [-3.2, -3.16, acc(3.16)], [-2.4, -2.48, acc(2.48)], [-1.6, -1.46, acc(1.46)],
    [-0.8, -0.78, acc(0.78)], [-0.08, -0.18, 0.64], [0.08, 0.18, 0.64], [0.8, 0.78, acc(0.78)],
    [1.6, 1.46, acc(1.46)], [2.4, 2.48, acc(2.48)], [3.2, 3.16, acc(3.16)], [4.0, 4.02, 0.68],
  ];
  const routes = coilTargets.map(([rx, cx, R]) => {
    const [ax, ay, az] = attach(cx, R);
    const p0 = [rx, RACK_TOP + 0.2, RACK_Z - 0.05];
    return [p0, [(rx + ax) / 2, Math.max(ay, p0[1]) + 0.14, (p0[2] + az) / 2 + 0.05], [ax, ay, az]];
  });
  for (const pts of routes) capacitors.add(pipe({ points: pts, r: 0.034, tone: "graphite", flanges: false }));
  stage.registerPart("capacitors", capacitors, { anchor: [-2.8, RACK_TOP + 0.05, RACK_Z + 0.23], accent: "teal" });

  const drive = flowRibbon({ curves: routes, radius: 0.05, color: "gold", speed: 0.8, particleCount: 64, opacity: 0.7, swirlAmp: 0.008, swirlFreq: 1.5 });
  const giveBack = flowRibbon({ curves: routes.map((r) => [...r].reverse()), radius: 0.055, color: "teal", speed: 0.8, particleCount: 64, opacity: 0.75, swirlAmp: 0.008, swirlFreq: 1.5 });
  const current = new THREE.Group();
  current.add(drive.group, giveBack.group);
  stage.registerPart("current", current, { anchor: routes[coilTargets.findIndex(([rx]) => rx === -1.6)][1], accent: "teal" });

  // 7. MAGNETIC FIELD LINES: pinch with compression, bulge on expansion, wrap around each FRC
  const fieldUniforms = {
    uPinch: { value: 0 }, uBulge: { value: 0 }, uCenter: { value: 0 }, uOpacity: { value: 1 },
    uRingA: { value: -2 }, uRingB: { value: 2 }, uRingRA: { value: 0.1 }, uRingRB: { value: 0.1 },
    uDark: { value: dark ? 1 : 0 }, uColor: { value: registeredUniform({ accent: "cobalt" }) },
  };
  const fieldMat = lessonShader({
    uniforms: fieldUniforms,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      uniform float uPinch, uBulge, uCenter, uRingA, uRingB, uRingRA, uRingRB; varying float vGain;
      void main(){ vec3 p = position; float g = exp(-pow((p.x - uCenter)/0.55, 2.0));
        p.yz *= 1.0 - 0.6*uPinch*g + 0.3*uBulge*g;
        float rr = max(1e-4, length(p.yz));
        float wa = exp(-pow((p.x - uRingA)/(2.0*uRingRA + 0.05), 2.0));
        float wb = exp(-pow((p.x - uRingB)/(2.0*uRingRB + 0.05), 2.0));
        float minR = max(uRingRA*1.15*wa, uRingRB*1.15*wb);
        if (rr < minR) p.yz *= minR / rr;
        vGain = 1.0 + 1.6*uPinch*g;
        gl_Position = projectionMatrix*modelViewMatrix*vec4(p,1.0); }`,
    fragmentShader: /* glsl */ `
      uniform float uOpacity, uDark; uniform vec3 uColor; varying float vGain;
      // The lines always sit inside the pale clay chamber, so dark mode keeps them deep and denser.
      void main(){ vec3 c = mix(uColor, uColor*0.78, uDark);
        gl_FragColor = vec4(c, clamp((0.34 + 0.22*uDark)*vGain*uOpacity, 0.0, 0.95)); }`,
  });
  const field = new THREE.Group();
  field.userData.isFlowRibbon = true;
  field.position.y = AXIS_Y;
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2 + 0.35;
    const pts = [];
    for (let i = 0; i <= 120; i++) {
      const x = -HALF + 0.1 + (i / 120) * (2 * HALF - 0.2);
      const r = 0.66 * chamberR(x);
      pts.push(new THREE.Vector3(x, Math.sin(a) * r, Math.cos(a) * r));
    }
    field.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 320, 0.0075, 6, false), fieldMat));
  }
  stage.registerPart("field", field, { anchor: [0.62, 0.15, 0.02], accent: "cobalt" });

  // 8. THE TWO FRC PLASMOIDS ("plasma donuts")
  const west = makePlasmoid(dark);
  const east = makePlasmoid(dark);
  stage.registerPart("frc_west", west.group, { anchor: [0, 1.0, 0], accent: "orange" });
  stage.registerPart("frc_east", east.group, { anchor: [0, 1.0, 0], accent: "orange" });

  // 9. FUSION: burn flash, plus D-T neutrons streaking straight out through the magnets
  const fusion = new THREE.Group();
  fusion.userData.isFlowRibbon = true;
  const flashUniforms = { uOpacity: { value: 0 }, uDark: { value: dark ? 1 : 0 }, uCore: { value: registeredUniform({ key: "plumeCore" }) }, uHalo: { value: registeredUniform({ accent: "orange" }) } };
  const flash = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 20),
    lessonShader({
      uniforms: flashUniforms, transparent: true, depthWrite: false,
      vertexShader: `varying vec3 vN; void main(){ vN = normalize(normalMatrix*normal); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
      fragmentShader: `uniform float uOpacity, uDark; uniform vec3 uCore, uHalo; varying vec3 vN;
        void main(){ float f = pow(abs(normalize(vN).z), 2.0); vec3 c = mix(uHalo, uCore, f);
          float a = (0.1 + 0.9*f) * uOpacity; if (a < 0.01) discard; gl_FragColor = vec4(c, a); }`,
    }),
  );
  flash.renderOrder = 4;
  fusion.add(flash);
  stage.registerPart("fusion", fusion, { anchor: [0, AXIS_Y + 0.05, 0.02], accent: "ember" });

  const NEUTRONS = 56;
  const nMat = themedBasicMaterial({ accent: "ember" }, { transparent: true, opacity: 0, depthWrite: false });
  const neutrons = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.007, 0.007, 0.22, 5), nMat, NEUTRONS);
  neutrons.userData.isFlowRibbon = true;
  const dirs = [];
  for (let i = 0; i < NEUTRONS; i++) {
    const yv = 1 - (2 * (i + 0.5)) / NEUTRONS;
    const rr = Math.sqrt(1 - yv * yv);
    const th = i * 2.39996;
    dirs.push(new THREE.Vector3(Math.cos(th) * rr * 0.75, yv, Math.sin(th) * rr).normalize());
  }
  stage.registerPart("neutrons", neutrons, { anchor: [0.42, AXIS_Y + 0.42, 0.12], accent: "ember" });

  const custom = [west.uniforms, east.uniforms, fieldUniforms, flashUniforms];
  const tmpM = new THREE.Matrix4();
  const tmpQ = new THREE.Quaternion();
  const tmpS = new THREE.Vector3();
  const tmpP = new THREE.Vector3();
  const yAxis = new THREE.Vector3(0, 1, 0);
  let elapsed = 0;

  function placePlasmoid(pl, xMetres, sim, visible) {
    const x = xMetres * M2U;
    const squeeze = 1 - 0.5 * (sim.compressProg ?? 0);
    const swell = 1 + 0.3 * (sim.expand ?? 0);
    const r = 0.7 * chamberR(x) * squeeze * swell * (0.3 + 0.7 * (sim.formGrow ?? 1));
    pl.group.position.set(x, AXIS_Y, 0);
    pl.group.scale.setScalar(r);
    // FRCs are prolate: the separatrix haze is elongated along the axis; once merged the single
    // plasmoid stretches further while the current ring stays round so its hole stays readable.
    const merge = Math.min(1, Math.max(0, sim.mergeProg ?? 0));
    pl.haze.scale.set(1.5 + 0.7 * merge, 1, 1);
    pl.ring.scale.set(1 + 0.6 * merge, 1, 1);
    const focus = pl.group.userData.focusOpacityScale ?? 1;
    const reveal = pl.group.userData.revealAlpha ?? 1;
    pl.uniforms.uOpacity.value = visible * (0.6 + 0.4 * (sim.plasmaGlow ?? 0.5)) * focus * reveal;
    pl.uniforms.uHeat.value = Math.min(1, (sim.compressProg ?? 0) * 1.1 + (sim.flash ?? 0));
    pl.uniforms.uTime.value = elapsed;
    return { x, r };
  }

  return {
    engineKind: "A",
    getRegisteredIds: () => stage.getRegisteredIds(),
    getCameraPresets: () => stage.getCameraPresets(),
    setFocus: (ids, accents) => stage.setFocus(ids ?? null, accents || undefined),
    setReveal: (ids) => stage.setReveal(ids ?? null),
    setCamera: (preset, zoom) => stage.goToCamera(preset || "hero", zoom),
    resetCamera: () => stage.resetCamera(),
    setTheme(theme) {
      dark = theme === "dark";
      stage.setTheme(dark ? "dark" : "light");
      for (const u of custom) u.uDark.value = dark ? 1 : 0;
    },
    resize: () => stage.resize(),
    getCalloutPos: (id) => stage.projectAnchor(id),
    update(dt, sim = {}) {
      const safeDt = Number.isFinite(dt) ? Math.max(0, Math.min(dt, 0.1)) : 0.016;
      elapsed += safeDt;
      const vis = sim.ringVisible ?? 1;

      const a = placePlasmoid(west, sim.westX ?? -2.7, sim, vis);
      const b = placePlasmoid(east, sim.eastX ?? 2.7, sim, vis);

      const cx = (sim.mergedX ?? 0) * M2U;
      fieldUniforms.uPinch.value = sim.fieldPinch ?? 0;
      fieldUniforms.uBulge.value = sim.expand ?? 0;
      fieldUniforms.uCenter.value = cx;
      fieldUniforms.uRingA.value = a.x;
      fieldUniforms.uRingB.value = b.x;
      fieldUniforms.uRingRA.value = vis > 0.05 ? a.r : 0;
      fieldUniforms.uRingRB.value = vis > 0.05 ? b.r : 0;
      fieldUniforms.uOpacity.value = (field.userData.focusOpacityScale ?? 1) * (field.userData.revealAlpha ?? 1);

      const fl = sim.flash ?? 0;
      flash.position.set(cx, AXIS_Y, 0);
      flash.scale.setScalar(0.08 + 0.3 * fl);
      flash.visible = fl > 0.01;
      flashUniforms.uOpacity.value =
        Math.min(1, fl * 1.1) * (fusion.userData.focusOpacityScale ?? 1) * (fusion.userData.revealAlpha ?? 1);

      const nb = sim.neutronBurst ?? 0;
      const travel = sim.neutronTravel ?? 0;
      nMat.opacity = Math.min(0.9, nb) * (neutrons.userData.focusOpacityScale ?? 1) * (neutrons.userData.revealAlpha ?? 1);
      for (let i = 0; i < NEUTRONS; i++) {
        const d = dirs[i];
        const dist = 0.12 + (1.4 + (0.5 * ((i * 37) % 11)) / 11) * travel;
        tmpP.set(cx + d.x * dist, AXIS_Y + d.y * dist, d.z * dist);
        tmpQ.setFromUnitVectors(yAxis, d);
        tmpS.set(1, 0.6 + 1.6 * travel, 1);
        tmpM.compose(tmpP, tmpQ, tmpS);
        neutrons.setMatrixAt(i, tmpM);
      }
      neutrons.instanceMatrix.needsUpdate = true;

      drive.update(safeDt, { speedScale: 1.2, opacityScale: sim.driveCurrent ?? 0 });
      giveBack.update(safeDt, { speedScale: 1.2, opacityScale: 1.4 * (sim.returnCurrent ?? 0) });

      stage.render(safeDt);
    },
  };
}

globalThis.STUDIO_SCENE = { mount };
