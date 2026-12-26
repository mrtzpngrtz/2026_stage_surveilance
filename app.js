'use strict';
/*
 * Überwachungszentrale – Webcam auf einer flachen Monitorwand.
 *
 * Aufbau:
 *  - Jeder Kameraframe wird auf 4:3 zugeschnitten und in einen Ringpuffer
 *    (WebGL2-Texture-Array) geschrieben. So kann jeder Monitor das Bild mit
 *    eigenem Zeitversatz zeigen.
 *  - Ein einziger Fragment-Shader zeichnet die komplette Wand: Regal, Gehäuse,
 *    Bedienleiste und Röhrenbild (Scanlines, Rauschen, Bildlauf, Störungen).
 *  - Die Einblendungen (CAM-Nummer, Ort, Datum, REC) entstehen in einem
 *    2D-Canvas-Atlas und werden im Shader auf die Röhre gemappt.
 */
(() => {
  // ---------------------------------------------------------------- Konstanten
  const HIST_W = 384, HIST_H = 288, LAYERS = 48, SRC_FPS = 30;
  const TW = 192, TOSD = 144, TPL = 24, TH = TOSD + TPL;   // Atlas-Kachel: Bild-OSD + Typenschild
  const FONT = '"VT323", "Courier New", monospace';
  const DENSITIES = [420, 320, 250, 200, 165, 135, 110];   // Ziel-Monitorbreite in CSS-px
  const MAX_CELLS = 240;
  const MODES = [['S/W', 1], ['Farbe', 3], ['Bernstein', 2]];
  const AREAS = [
    'ZELLENTRAKT A', 'GANG 1', 'HOFGANG', 'SCHLEUSE 2', 'BESUCHERRAUM', 'ZELLE 114',
    'KANTINE', 'TOR NORD', 'WERKSTATT', 'ISOLATION', 'ZELLENTRAKT B', 'GANG 2',
    'KRANKENSTATION', 'ZAUN OST', 'WÄSCHEREI', 'ZELLE 207', 'TREPPENHAUS B', 'AUFNAHME',
    'SPORTHALLE', 'PFORTE', 'BIBLIOTHEK', 'LADEZONE', 'GANG 3', 'ZELLE 312', 'KÜCHE',
    'TOR SÜD', 'ARBEITSHALLE', 'ZAUN WEST', 'SICHERUNGSRAUM', 'ZELLENTRAKT C', 'DACH NORD', 'KELLER',
  ];
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------------------------------------------------------------- DOM
  const $ = (id) => document.getElementById(id);
  const canvas = $('wall'), video = $('cam'), bootEl = $('boot');
  const errEl = $('err'), gridEl = $('grid'), menuBtn = $('menuBtn'), menu = $('menu');
  const modeBtn = $('modeBtn'), delayBtn = $('delayBtn'), lessBtn = $('lessBtn'), moreBtn = $('moreBtn');
  const startBtn = $('startBtn'), testBtn = $('testBtn');

  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const pad = (n) => String(n).padStart(2, '0');

  function showErr(msg) { errEl.textContent = msg; errEl.hidden = false; }

  // ---------------------------------------------------------------- WebGL
  const gl = canvas.getContext('webgl2', {
    antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance',
  });
  if (!gl) {
    showErr('Kein WebGL2.');
    startBtn.disabled = testBtn.disabled = true;
    return;
  }

  const VS = `#version 300 es
out vec2 vUV;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUV = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  // Kameraframe -> 4:3-Ebene im Ringpuffer
  const FS_CAPTURE = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec4 uCrop;
in vec2 vUV;
out vec4 o;
void main() { o = vec4(texture(uSrc, uCrop.xy + vUV * uCrop.zw).rgb, 1.0); }`;

  // Die komplette Wand
  const FS_WALL = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;

uniform vec2  uRes;
uniform vec2  uGrid;
uniform float uTime;
uniform float uPx;
uniform int   uHead;
uniform int   uLayers;
uniform int   uMode;
uniform float uLod;
uniform float uLines;
uniform vec3  uCasing;   // halbe Breite, halbe Höhe, Radius
uniform vec4  uScreen;   // Mitte xy (relativ zur Zelle), halbe Größe
uniform float uScreenR;
uniform vec2  uStrip;    // Mitte y, halbe Höhe des Bedienfelds
uniform vec2  uTop;      // Mitte y, halbe Höhe des Etiketts
uniform vec2  uTileUV;
uniform float uOsdFrac;
uniform sampler2DArray uHist;
uniform sampler2D uOSD;
uniform highp sampler2D uCells;

out vec4 outColor;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float sdBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
float fill(float d) { return 1.0 - smoothstep(-0.75, 0.75, d); }
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

vec3 phosphor(float l, vec3 rgb, float v) {
  l = max(l, 0.0);
  if (uMode == 0) return mix(vec3(0.66, 1.0, 0.74), vec3(0.80, 1.0, 0.86), v) * l;
  if (uMode == 1) return mix(vec3(0.86, 0.92, 1.0), vec3(1.0, 0.97, 0.9), v) * l;
  if (uMode == 2) return mix(vec3(1.0, 0.6, 0.18), vec3(1.0, 0.7, 0.3), v) * l;
  return mix(vec3(l), max(rgb, 0.0), 0.65);
}

void main() {
  vec2 p   = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);      // y nach unten
  vec2 cs  = uRes / uGrid;
  vec2 cid = clamp(floor(p / cs), vec2(0.0), uGrid - 1.0);
  vec2 lp  = p - (cid + 0.5) * cs;                                // relativ zur Zellenmitte

  ivec2 tb = ivec2(int(cid.x) * 4, int(cid.y));
  vec4 P0 = texelFetch(uCells, tb, 0);                  // zoom, panX, panY, rot
  vec4 P1 = texelFetch(uCells, tb + ivec2(1, 0), 0);    // spiegeln, versatz, hell, pixel
  vec4 P2 = texelFetch(uCells, tb + ivec2(2, 0), 0);    // rauschen, bildlauf, zittern, signalverlust
  vec4 P3 = texelFetch(uCells, tb + ivec2(3, 0), 0);    // power, fisheye, tönung, kontrast

  float seed  = hash12(cid * 1.731 + 4.2);
  float power = P3.x;
  float layer = float((uHead - int(P1.y + 0.5) + uLayers * 4) % uLayers);
  float lit   = smoothstep(0.3, 1.0, power);
  float avg   = luma(textureLod(uHist, vec3(0.5, 0.5, layer), 12.0).rgb);
  float spill = mix(avg * P1.z, 0.55, P2.w) * lit;
  vec3  spillCol = phosphor(1.0, vec3(0.85), P3.z);

  // ---------------- Regal (flach, keine Wölbung)
  vec3 col;
  float gapY = cs.y * 0.5 - uCasing.y;
  if (abs(lp.y) > uCasing.y) {
    float t = lp.y > 0.0 ? (lp.y - uCasing.y) / (2.0 * gapY)
                         : 0.5 + (lp.y + cs.y * 0.5) / (2.0 * gapY);
    col = mix(vec3(0.16, 0.165, 0.17), vec3(0.045, 0.047, 0.05), t);
    col += vec3(0.09) * (1.0 - smoothstep(0.0, 0.15, t));
  } else {
    col = vec3(0.026, 0.028, 0.031);
  }
  col *= 0.88 + 0.24 * hash12(floor(p / (2.0 * uPx)));
  col += spillCol * spill * 0.06;

  float dCase = sdBox(lp, uCasing.xy, uCasing.z);
  col *= mix(0.4, 1.0, smoothstep(0.0, max(gapY, 2.0) * 1.6, dCase));

  // ---------------- Gehäuse (Industrie-Monitor)
  vec3 cc;
  {
    const float e = 1.0;
    vec2 g = vec2(sdBox(lp + vec2(e, 0.0), uCasing.xy, uCasing.z) - sdBox(lp - vec2(e, 0.0), uCasing.xy, uCasing.z),
                  sdBox(lp + vec2(0.0, e), uCasing.xy, uCasing.z) - sdBox(lp - vec2(0.0, e), uCasing.xy, uCasing.z));
    vec2 n = g / max(length(g), 1e-4);
    float bw  = min(uCasing.x, uCasing.y) * 0.035;
    float bev = 1.0 - smoothstep(0.0, bw, -dCase);
    float li  = dot(n, normalize(vec2(-0.35, -1.0)));
    float vy  = lp.y / uCasing.y;
    cc = vec3(0.118, 0.121, 0.126) * (1.06 - 0.12 * vy);
    cc *= 1.0 + bev * li * 0.9;
    cc *= 0.94 + 0.12 * hash12(floor(p / uPx) + 7.0);
  }
  vec2 sl = lp - uScreen.xy;
  float dScr = sdBox(sl, uScreen.zw, uScreenR);
  cc += spillCol * spill * 0.1 * exp(-max(dScr, 0.0) / (uScreen.w * 0.3));

  // Schräge schwarze Blende um die Röhre
  float rec  = min(uCasing.x, uCasing.y) * 0.075;
  float dRec = sdBox(sl, uScreen.zw + rec, uScreenR + rec * 0.3);
  {
    vec2 a = abs(sl) - uScreen.zw;
    float sh = a.y > a.x ? (sl.y < 0.0 ? 0.35 : 1.3) : (sl.x < 0.0 ? 0.8 : 0.6);
    float t = clamp(max(a.x, a.y) / rec, 0.0, 1.0);
    vec3 rc = vec3(0.042, 0.043, 0.046) * sh * (0.75 + 0.5 * t);
    rc += spillCol * spill * 0.08 * (1.0 - t);
    cc *= 1.0 - 0.45 * (1.0 - smoothstep(0.0, 2.0 * uPx, dRec)) * step(0.0, dRec);
    cc = mix(cc, rc, fill(dRec));
  }

  {   // Klebeetikett mit Kanalnummer oben
    vec2 pc = vec2(0.0, uTop.x);
    vec2 ph = vec2(uCasing.x * 0.2, uTop.y);
    float dPl = sdBox(lp - pc, ph, 0.5 * uPx);
    vec2 pu = (lp - pc) / (ph * 2.0) + 0.5;
    float A = ph.x / ph.y;
    // Schild-Bereich im Atlas ist 192x24 Pixel (Seitenverhältnis 8:1)
    vec2 au = vec2(clamp(0.5 + (pu.x - 0.5) * A / 8.0, 0.01, 0.99), clamp(pu.y, 0.04, 0.96));
    float txt = texture(uOSD, (cid + vec2(au.x, uOsdFrac + au.y * (1.0 - uOsdFrac))) * uTileUV).a;
    vec3 paper = vec3(0.74, 0.73, 0.69) * (0.9 + 0.1 * hash12(floor(lp / (2.0 * uPx)) + seed * 40.0));
    paper = mix(paper, vec3(0.06), txt);
    cc *= 1.0 - 0.3 * (1.0 - smoothstep(0.0, 1.5 * uPx, dPl)) * step(0.0, dPl);
    cc = mix(cc, paper, fill(dPl));
  }

  // Bedienfeld unten
  vec2 sp = lp - vec2(0.0, uStrip.x);
  float shh = uStrip.y;
  {
    float dP = sdBox(sp, vec2(uCasing.x * 0.86, shh), 1.0 * uPx);
    cc = mix(cc, vec3(0.088, 0.09, 0.094) * (0.9 + 0.2 * smoothstep(shh, -shh, sp.y)), fill(dP));
    cc *= 1.0 - 0.4 * (1.0 - smoothstep(0.0, 1.5 * uPx, abs(dP)));
  }
  for (int i = 0; i < 2; i++) {   // Griffe
    float sx = i == 0 ? -1.0 : 1.0;
    float hw = uCasing.x * 0.022;
    vec2 hq = sp - vec2(sx * uCasing.x * 0.93, 0.0);
    float dH = sdBox(hq, vec2(hw, shh * 0.95), hw);
    vec3 hc = vec3(0.05, 0.052, 0.055) * (0.8 + 1.4 * (1.0 - abs(hq.x + hw * 0.3) / hw));
    cc *= 1.0 - 0.5 * (1.0 - smoothstep(0.0, hw, dH)) * step(0.0, dH);
    cc = mix(cc, hc, fill(dH));
  }
  for (int j = 0; j < 6; j++) {   // Tasten
    float bs = min(shh * 0.26, uCasing.x * 0.032);
    vec2 bq = sp - vec2(uCasing.x * (-0.76 + float(j - (j / 3) * 3) * 0.1), shh * (j < 3 ? -0.42 : 0.42));
    float dB = sdBox(bq, vec2(bs), bs * 0.12);
    vec3 bc = vec3(0.4, 0.4, 0.39) * (0.8 + 0.35 * smoothstep(bs, -bs, bq.y));
    cc *= 1.0 - 0.45 * (1.0 - smoothstep(0.0, 1.5 * uPx, dB)) * step(0.0, dB);
    cc = mix(cc, bc, fill(dB));
  }
  {   // Drehknöpfe
    float kr = min(shh * 0.48, uCasing.x * 0.05);
    for (int i = 0; i < 6; i++) {
      vec2 kq = sp - vec2(uCasing.x * (-0.32 + float(i) * 0.15), shh * 0.12);
      float dK = length(kq) - kr;
      cc *= mix(1.0, 0.5, (1.0 - smoothstep(0.0, kr * 0.35, dK)) * step(0.0, dK));
      float kl = smoothstep(1.2, -0.8, (kq.x * 0.5 + kq.y) / kr);
      vec3 knob = vec3(0.03, 0.031, 0.033) + vec3(0.09) * kl;
      float ang = fract(seed * 7.0 + float(i) * 0.37) * 4.5 - 2.25;
      vec2 dir = vec2(sin(ang), -cos(ang));
      float along  = dot(kq, dir);
      float across = abs(dot(kq, vec2(-dir.y, dir.x)));
      float mark = step(kr * 0.45, along) * step(along, kr * 0.85) * (1.0 - smoothstep(kr * 0.06, kr * 0.13, across));
      knob = mix(knob, vec3(0.7), mark);
      cc = mix(cc, knob, fill(dK));
    }
  }
  {   // Netzschalter + LED
    float bs = min(shh * 0.42, uCasing.x * 0.045);
    vec2 bq = sp - vec2(uCasing.x * 0.68, shh * 0.15);
    float dB = sdBox(bq, vec2(bs), bs * 0.1);
    cc *= 1.0 - 0.5 * (1.0 - smoothstep(0.0, 2.0 * uPx, dB)) * step(0.0, dB);
    cc = mix(cc, vec3(0.5, 0.5, 0.48) * (0.8 + 0.35 * smoothstep(bs, -bs, bq.y)), fill(dB));

    vec2 lc = vec2(uCasing.x * 0.81, -shh * 0.35);
    float lr = max(1.4 * uPx, shh * 0.13);
    float dL = length(sp - lc) - lr;
    float onL = step(0.5, power);
    vec3 led = onL > 0.5 ? (P2.w > 0.5 ? vec3(1.0, 0.55, 0.08) : vec3(1.0, 0.16, 0.08)) : vec3(0.18, 0.03, 0.02);
    cc = mix(cc, led, fill(dL));
    cc += led * 0.35 * exp(-max(dL, 0.0) / lr) * onL;
  }
  col = mix(col, cc, fill(dCase));

  // ---------------- Bildröhre
  float sm = fill(dScr);
  if (sm > 0.0) {
    vec2 uv = sl / (uScreen.zw * 2.0) + 0.5;

    // leichte Röhrenwölbung des einzelnen Bildschirms
    vec2 c2 = uv * 2.0 - 1.0;
    const float K = 0.025;
    c2 *= (1.0 + K * dot(c2, c2)) / (1.0 + K);
    vec2 suv = c2 * 0.5 + 0.5;
    float inImg = step(abs(c2.x), 1.0) * step(abs(c2.y), 1.0);

    // Ein-/Ausschalten: Punkt -> Linie -> Bild
    float pw = clamp(power, 0.0, 1.0);
    float hx = smoothstep(0.0, 0.3, pw);
    float vt = smoothstep(0.3, 1.0, pw);
    float vy = mix(0.008, 1.0, vt);
    float beam = (1.0 - smoothstep(vy * 0.5, vy * 0.5 + 0.008, abs(suv.y - 0.5)))
               * (1.0 - smoothstep(hx * 0.5, hx * 0.5 + 0.008, abs(suv.x - 0.5)))
               * step(0.001, pw);
    vec2 ruv = vec2(suv.x, 0.5 + (suv.y - 0.5) / vy);

    // Bildlauf (V-Hold) mit Austastlücke
    float blank = 0.0;
    if (abs(P2.y) > 1e-4) {
      float y = fract(ruv.y + P2.y) * 1.12;
      blank = step(1.0, y);
      ruv.y = min(y, 1.0);
    }

    // Zeilenzittern + wandernder Tracking-Streifen
    float fr   = mod(floor(uTime * 30.0), 1000.0);
    float line = floor(suv.y * uLines);
    float jit  = (hash12(vec2(line, fr + seed * 91.0)) - 0.5) * P2.z;
    float bandY = fract(uTime * 0.07 + seed);
    float band = exp(-pow((suv.y - bandY) * 22.0, 2.0));
    jit += band * (hash12(vec2(line * 1.7, fr)) - 0.5) * (0.004 + P2.z * 2.0);
    jit += sin(suv.y * 36.0 + uTime * 2.3 + seed * 6.28) * 0.0007;
    ruv.x += jit;

    // "Kameraposition": Zoom, Schwenk, Neigung, Spiegelung, Weitwinkel
    vec2 q = ruv - 0.5;
    q.x *= P1.x * 1.333333;
    float cr = cos(P0.w), sr = sin(P0.w);
    q = vec2(cr * q.x - sr * q.y, sr * q.x + cr * q.y);
    q.x /= 1.333333;
    q /= P0.x;
    float r2 = dot(q * vec2(2.0, 1.5), q * vec2(2.0, 1.5));
    q *= (1.0 + P3.y * r2) / (1.0 + P3.y);
    vec2 cu = q + P0.yz + 0.5;
    if (P1.w > 0.5) { vec2 gg = vec2(P1.w, floor(P1.w * 0.75)); cu = (floor(cu * gg) + 0.5) / gg; }
    cu = clamp(cu, vec2(0.001), vec2(0.999));

    vec3 v  = textureLod(uHist, vec3(cu, layer), uLod).rgb;
    vec3 bl = textureLod(uHist, vec3(cu, layer), uLod + 2.5).rgb;
    v = clamp((v - 0.5) * P3.w + 0.52, 0.0, 1.0) * P1.z;

    // Rauschen / Schnee
    vec2 gp = floor(p / max(1.0, 1.25 * uPx));
    float sn = hash12(gp + vec2(mod(fr, 61.0) * 17.31, mod(fr, 53.0) * 9.17));
    float streak = hash12(vec2(line, mod(fr, 97.0) + 3.0));
    v += (sn - 0.5) * P2.x;
    v = mix(v, vec3(sn * (0.5 + 0.7 * streak)), P2.w);

    // Einblendungen (laufen mit dem Bild mit)
    vec2 ou = clamp(ruv, vec2(0.004), vec2(0.996));
    vec4 osd = texture(uOSD, (cid + vec2(ou.x, ou.y * uOsdFrac)) * uTileUV);
    v = mix(v, osd.rgb, osd.a);

    // Brummbalken + Flackern
    float hum = 0.5 + 0.5 * sin((suv.y - uTime * 0.12 + seed) * 6.2831);
    v *= 1.0 - 0.08 * smoothstep(0.6, 1.0, hum);
    v *= 0.985 + 0.03 * hash12(vec2(fr, seed * 50.0));

    float l = luma(v);
    vec3 c = phosphor(l, v, P3.z) * 1.2;
    c += phosphor(luma(bl) * P1.z, bl * P1.z, P3.z) * 0.22 * (1.0 - P2.w);

    // Scanlines
    float s = sin(suv.y * uLines * 3.14159265);
    c *= mix(mix(0.55, 1.0, s * s), 1.0, clamp(l, 0.0, 1.0) * 0.35);

    vec3 white = phosphor(1.0, vec3(1.0), P3.z);
    c = mix(white * 1.7, c * (1.0 + 1.2 * (1.0 - vt)), vt);
    c *= beam * (1.0 - blank) * inImg;

    vec2 vv = clamp(suv, 0.0, 1.0);
    c *= pow(max(16.0 * vv.x * vv.y * (1.0 - vv.x) * (1.0 - vv.y), 0.0), 0.25);

    // Glas: dunkle Grundfarbe, Spiegelung, abgedunkelter Rand
    vec3 glass = vec3(0.028, 0.034, 0.032);
    vec2 rq = (uv - vec2(0.27, 0.15)) * vec2(1.7, 2.8);
    float refl = exp(-dot(rq, rq) * 2.5) * 0.05;
    vec3 scr = glass + c + refl;
    scr *= mix(0.3, 1.0, smoothstep(0.0, uScreen.w * 0.1, -dScr));
    col = mix(col, scr, sm);
  }

  // Raum
  vec2 gv = p / uRes - 0.5;
  col *= 1.0 - dot(gv, gv) * 0.5;
  col += (hash12(p + fract(uTime * 7.0) * 113.0) - 0.5) / 255.0;
  outColor = vec4(col, 1.0);
}`;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function program(fs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  let capProg, wallProg;
  try {
    capProg = program(FS_CAPTURE);
    wallProg = program(FS_WALL);
  } catch (e) {
    console.error(e);
    showErr('Shader-Fehler: ' + e.message);
    startBtn.disabled = testBtn.disabled = true;
    return;
  }
  gl.bindVertexArray(gl.createVertexArray());

  function texParams(target, minF, magF, wrap = gl.CLAMP_TO_EDGE) {
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, minF);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, magF);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, wrap);
  }

  // Einheit 0: aktueller Quellframe
  const liveTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, liveTex);
  texParams(gl.TEXTURE_2D, gl.LINEAR, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

  // Einheit 1: Ringpuffer mit Mipmaps (für Glühen & Umgebungslicht)
  const histLevels = Math.floor(Math.log2(Math.max(HIST_W, HIST_H))) + 1;
  const histTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, histTex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, histLevels, gl.RGBA8, HIST_W, HIST_H, LAYERS);
  texParams(gl.TEXTURE_2D_ARRAY, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR);
  const fbo = gl.createFramebuffer();

  // Einheit 2: Einblendungs-Atlas
  const osdTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, osdTex);
  texParams(gl.TEXTURE_2D, gl.LINEAR, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));

  // Einheit 3: Parameter pro Monitor (4 Texel RGBA32F je Zelle)
  let cellTex = null, cellData = null;

  const osdCanvas = document.createElement('canvas');
  const octx = osdCanvas.getContext('2d');

  // ---------------------------------------------------------------- Zustand
  let dpr = 1, W = 1, H = 1, cssW = 1, cssH = 1, cols = 0, rows = 0, geo = null;
  let densityIdx = 3, mode = 0, delayOn = true;
  let cells = [];
  let head = 0, srcKind = 'none', running = false;
  let nextCap = 0, captures = 0, evTimer = 3;
  let osdDirty = true, osdSecond = -1;

  // ---------------------------------------------------------------- Layout
  function layout() {
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    cssW = Math.max(1, window.innerWidth);
    cssH = Math.max(1, window.innerHeight);
    W = Math.round(cssW * dpr);
    H = Math.round(cssH * dpr);
    canvas.width = W;
    canvas.height = H;

    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    let target = DENSITIES[densityIdx], c = 1, r = 1;
    for (let i = 0; i < 60; i++) {
      c = Math.max(1, Math.round(cssW / target));
      r = Math.max(1, Math.round(cssH / ((cssW / c) * 0.84)));
      if (c * r <= MAX_CELLS && c * TW <= maxTex && r * TH <= maxTex) break;
      target *= 1.1;
    }
    const changed = c !== cols || r !== rows;
    cols = c;
    rows = r;

    // Geometrie in Render-Pixeln, relativ zur Zellenmitte (y nach unten)
    const cw = W / cols, ch = H / rows;
    const inset = Math.max(1.5 * dpr, cw * 0.02);
    const chw = cw / 2 - inset, chh = ch / 2 - inset;
    const mm = Math.min(chw, chh);
    const m = mm * 0.08, rec = mm * 0.075;
    const topBand = chh * 2 * 0.09, stripH = chh * 2 * 0.16;
    const availW = chw * 2 - 2 * m - 2 * rec;
    const availH = chh * 2 - topBand - stripH - 2 * rec - m * 0.5;
    let sw = availW, sh = sw * 0.75;
    if (sh > availH) { sh = availH; sw = sh / 0.75; }
    const scy = -chh + topBand + rec + (availH - sh) / 2 + sh / 2;
    geo = {
      casing: [chw, chh, mm * 0.025],
      screen: [0, scy, sw / 2, sh / 2],
      screenR: Math.min(sw, sh) * 0.035,
      strip: [chh - stripH / 2 - m * 0.3, stripH * 0.4],
      top: [-chh + topBand * 0.55, topBand * 0.36],
      lines: Math.max(40, sh / Math.max(3, 2.4 * dpr)),
      lod: Math.max(0, Math.log2(HIST_H / sh)),
    };
    gridEl.textContent = `${cols}×${rows}`;
    return changed;
  }

  // ---------------------------------------------------------------- Monitore
  function makeCam() {
    const zoom = Math.random() < 0.35 ? 1 : rand(1.15, 2.3);
    const m = (0.5 - 0.5 / zoom) * 0.85;
    const wide = zoom > 1.12;
    return {
      zoom,
      px: rand(-m, m),
      py: rand(-m, m),
      rot: wide && Math.random() < 0.35 ? rand(-0.06, 0.06) : 0,
      mirror: Math.random() < 0.3 ? -1 : 1,
      pix: Math.random() < 0.12 ? Math.round(rand(36, 80)) : 0,
      fish: wide && Math.random() < 0.2 ? rand(0.15, 0.35) : 0,
    };
  }
  const randDelay = () => (Math.random() < 0.55 ? 0 : Math.round(rand(3, LAYERS - 1)));

  function makeCell(i) {
    return {
      cx: i % cols,
      cy: Math.floor(i / cols),
      no: i + 1,
      label: i < AREAS.length ? AREAS[i] : `ZELLE ${100 + ((i * 37) % 300)}`,
      cam: makeCam(),
      delay: randDelay(),
      bright: rand(0.82, 1.12),
      contrast: rand(0.95, 1.35),
      noise: rand(0.04, 0.13),
      tint: Math.random(),
      rec: Math.random() < 0.65,
      baseJit: rand(0.0004, 0.0018),
      on: false, power: 0, pFrom: 0, pTo: 0, pStart: 0, pDur: 1,
      ev: null, evStart: 0, evEnd: 0, roll: 0, rollSpeed: 0, jitter: 0, loss: 0,
    };
  }

  function setPower(c, on, start, dur) {
    c.on = on;
    c.pFrom = c.power;
    c.pTo = on ? 1 : 0;
    c.pStart = start;
    c.pDur = dur;
    if (!on && c.ev) endEvent(c);
  }

  function rebuildCells(now) {
    cells = [];
    for (let i = 0; i < cols * rows; i++) cells.push(makeCell(i));
    cellData = new Float32Array(cols * rows * 16);
    if (cellTex) gl.deleteTexture(cellTex);
    cellTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, cellTex);
    texParams(gl.TEXTURE_2D, gl.NEAREST, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, cols * 4, rows, 0, gl.RGBA, gl.FLOAT, null);
    osdCanvas.width = cols * TW;
    osdCanvas.height = rows * TH;
    osdDirty = true;
    if (running) {
      for (const c of cells) setPower(c, true, now + c.cy * 0.06 + rand(0, 0.6), rand(0.4, 0.7));
    }
    updateStatus();
  }

  // ---------------------------------------------------------------- Störungen
  const EVENTS = reduceMotion
    ? [['switch', 0.6], ['loss', 0.4]]
    : [['switch', 0.35], ['jitter', 0.3], ['roll', 0.2], ['loss', 0.15]];

  function startEvent(c, now) {
    let r = Math.random(), type = EVENTS[0][0];
    for (const [t, w] of EVENTS) { if ((r -= w) <= 0) { type = t; break; } }
    c.ev = type;
    c.evStart = now;
    if (type === 'switch') {          // Kamera umschalten: kurzer Schnee, neue Position
      c.evEnd = now + 0.35;
      c.cam = makeCam();
      if (Math.random() < 0.4) { c.delay = randDelay(); osdDirty = true; }
    } else if (type === 'jitter') {
      c.evEnd = now + rand(0.4, 1.6);
    } else if (type === 'roll') {
      c.evEnd = now + rand(1.2, 3.5);
      c.rollSpeed = rand(0.5, 1.6) * (Math.random() < 0.5 ? -1 : 1);
    } else {                          // Signalverlust
      c.evEnd = now + rand(2, 5);
      osdDirty = true;
    }
  }
  function endEvent(c) {
    if (c.ev === 'loss') osdDirty = true;
    c.ev = null;
    c.roll = 0;
    c.loss = 0;
  }

  function update(now, dt) {
    for (const c of cells) {
      const k = c.pDur > 0 ? clamp((now - c.pStart) / c.pDur, 0, 1) : 1;
      c.power = c.pFrom + (c.pTo - c.pFrom) * k;
      if (c.ev && now >= c.evEnd) endEvent(c);
      c.jitter = c.baseJit;
      c.loss = 0;
      switch (c.ev) {
        case 'roll': c.roll = (c.roll + c.rollSpeed * dt) % 1; break;
        case 'jitter': c.jitter = 0.006 + Math.random() * 0.03; break;
        case 'loss': c.loss = clamp((now - c.evStart) / 0.12, 0, 1); break;
        case 'switch': c.loss = 1 - clamp((now - c.evStart) / (c.evEnd - c.evStart), 0, 1) ** 3; break;
      }
    }
    if (running && cells.length) {
      evTimer -= dt;
      if (evTimer <= 0) {
        evTimer = rand(0.4, 1.6) * 40 / cells.length * (reduceMotion ? 3 : 1);
        const c = cells[(Math.random() * cells.length) | 0];
        if (!c.ev && c.on && c.power >= 1) startEvent(c, now);
      }
    }
  }

  function uploadCells() {
    for (const c of cells) {
      const o = (c.cy * cols + c.cx) * 16, m = c.cam;
      cellData[o] = m.zoom;       cellData[o + 1] = m.px;    cellData[o + 2] = m.py;     cellData[o + 3] = m.rot;
      cellData[o + 4] = m.mirror; cellData[o + 5] = delayOn ? c.delay : 0;
      cellData[o + 6] = c.bright; cellData[o + 7] = m.pix;
      cellData[o + 8] = c.noise;  cellData[o + 9] = c.roll;  cellData[o + 10] = c.jitter; cellData[o + 11] = c.loss;
      cellData[o + 12] = c.power; cellData[o + 13] = m.fish; cellData[o + 14] = c.tint;  cellData[o + 15] = c.contrast;
    }
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, cellTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols * 4, rows, gl.RGBA, gl.FLOAT, cellData);
  }

  // ---------------------------------------------------------------- Einblendungen
  function osdText(s, x, y, size, align) {
    octx.font = `${size}px ${FONT}`;
    octx.textAlign = align;
    octx.lineWidth = Math.max(3, size * 0.2);
    octx.strokeStyle = 'rgba(0,0,0,0.9)';
    octx.strokeText(s, x, y);
    octx.fillStyle = '#fff';
    octx.fillText(s, x, y);
  }

  function drawOSD(date) {
    octx.clearRect(0, 0, osdCanvas.width, osdCanvas.height);
    octx.textBaseline = 'top';
    octx.lineJoin = 'round';
    const blink = date.getSeconds() % 2 === 0;
    for (const c of cells) {
      const x = c.cx * TW, y = c.cy * TH;
      const lag = delayOn ? c.delay / SRC_FPS : 0;
      const d = lag ? new Date(date.getTime() - lag * 1000) : date;

      osdText(`CAM ${pad(c.no)}`, x + 16, y + 12, 24, 'left');
      osdText(c.label, x + 16, y + 34, 17, 'left');

      if (lag) {                                   // Wiedergabe mit Versatz
        osdText('PB', x + TW - 16, y + 13, 22, 'right');
        const tx = x + TW - 16 - octx.measureText('PB').width - 18;
        octx.beginPath();
        octx.moveTo(tx, y + 15); octx.lineTo(tx + 11, y + 22); octx.lineTo(tx, y + 29); octx.closePath();
        octx.lineWidth = 3; octx.strokeStyle = 'rgba(0,0,0,0.9)'; octx.stroke();
        octx.fillStyle = '#fff'; octx.fill();
      } else if (c.rec && blink) {                 // Aufnahme
        osdText('REC', x + TW - 16, y + 13, 22, 'right');
        const cx = x + TW - 16 - octx.measureText('REC').width - 11;
        octx.beginPath(); octx.arc(cx, y + 22, 5.5, 0, Math.PI * 2);
        octx.lineWidth = 3; octx.strokeStyle = 'rgba(0,0,0,0.9)'; octx.stroke();
        octx.fillStyle = '#fff'; octx.fill();
      }

      osdText(`${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`, x + 16, y + TOSD - 30, 18, 'left');
      osdText(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`, x + TW - 16, y + TOSD - 30, 18, 'right');

      if (c.ev === 'loss') {
        octx.fillStyle = '#000';
        octx.fillRect(x + 34, y + 56, TW - 68, 32);
        octx.strokeStyle = '#fff'; octx.lineWidth = 2;
        octx.strokeRect(x + 35, y + 57, TW - 70, 30);
        octx.font = `24px ${FONT}`; octx.textAlign = 'center'; octx.fillStyle = '#fff';
        octx.fillText('KEIN SIGNAL', x + TW / 2, y + 61);
      }

      // Typenschild unter der Röhre
      octx.font = `22px ${FONT}`; octx.textAlign = 'center'; octx.fillStyle = '#fff';
      octx.fillText(pad(c.no), x + TW / 2, y + TOSD + 2);
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, osdTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, osdCanvas);
  }

  // ---------------------------------------------------------------- Testbild (ohne Kamera)
  const testCanvas = document.createElement('canvas');
  testCanvas.width = 640;
  testCanvas.height = 480;
  const tctx = testCanvas.getContext('2d');

  function drawTest(t) {
    const c = tctx, w = 640, h = 480;
    const vx = w * 0.5 + Math.sin(t * 0.21) * 14, vy = h * 0.42;
    const S = (u) => 1 / (1 + u * 3.3);                               // Perspektive
    const P = (x, y, u) => { const s = S(u); return [vx + (x - vx) * s, vy + (y - vy) * s]; };
    const poly = (pts, fillStyle) => {
      c.beginPath();
      c.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]);
      c.closePath();
      c.fillStyle = fillStyle;
      c.fill();
    };
    // Gang
    poly([[0, 0], [w, 0], P(w, 0, 1), P(0, 0, 1)], '#151716');
    poly([[0, h], [w, h], P(w, h, 1), P(0, h, 1)], '#3b3e3c');
    poly([[0, 0], P(0, 0, 1), P(0, h, 1), [0, h]], '#272a28');
    poly([[w, 0], P(w, 0, 1), P(w, h, 1), [w, h]], '#222523');
    const b0 = P(0, 0, 1), b1 = P(w, h, 1);
    c.fillStyle = '#4b4e4b';
    c.fillRect(b0[0], b0[1], b1[0] - b0[0], b1[1] - b0[1]);
    const d0 = P(w * 0.42, h * 0.35, 1), d1 = P(w * 0.58, h, 1);
    c.fillStyle = '#1c1d1c';
    c.fillRect(d0[0], d0[1], d1[0] - d0[0], d1[1] - d0[1]);
    c.strokeStyle = 'rgba(0,0,0,0.35)';
    c.lineWidth = 1.5;
    for (let i = 1; i < 8; i++) {
      const a = P(0, h, i / 8), b = P(w, h, i / 8);
      c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke();
    }
    // Deckenlampen (eine flackert)
    for (let i = 0; i < 4; i++) {
      const u0 = 0.08 + i * 0.24, u1 = u0 + 0.07;
      const fl = i === 2 && (Math.sin(t * 37) > 0.6 || Math.sin(t * 3.1) > 0.9) ? 0.25 : 1;
      poly([P(w * 0.4, 0, u0), P(w * 0.6, 0, u0), P(w * 0.6, 0, u1), P(w * 0.4, 0, u1)], `rgba(235,240,230,${0.85 * fl})`);
    }
    // Zellentüren mit Gittern
    for (const x of [0, w]) {
      for (let i = 0; i < 4; i++) {
        const u0 = 0.06 + i * 0.24, u1 = u0 + 0.12;
        poly([P(x, h * 0.22, u0), P(x, h * 0.22, u1), P(x, h, u1), P(x, h, u0)], '#0e0f0e');
        c.strokeStyle = '#6a6d6a';
        c.lineWidth = 2 * S(u0) + 0.5;
        for (let k = 0; k <= 6; k++) {
          const u = u0 + (u1 - u0) * k / 6, a = P(x, h * 0.22, u), b = P(x, h, u);
          c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke();
        }
      }
    }
    // Wärter auf Rundgang
    const u = 0.42 + 0.38 * Math.sin(t * 0.3);
    const [fx, fy] = P(w * 0.5 + Math.sin(t * 0.55) * w * 0.16, h * 0.97, u);
    const FH = h * 0.95 * S(u), ph = t * 5.5;
    c.fillStyle = 'rgba(0,0,0,0.35)';
    c.beginPath(); c.ellipse(fx, fy, FH * 0.18, FH * 0.035, 0, 0, Math.PI * 2); c.fill();
    c.strokeStyle = '#0b0c0b';
    c.lineCap = 'round';
    c.lineWidth = FH * 0.085;
    for (const sg of [1, -1]) {
      c.beginPath(); c.moveTo(fx, fy - FH * 0.47); c.lineTo(fx + Math.sin(ph) * sg * FH * 0.11, fy - FH * 0.02); c.stroke();
    }
    c.lineWidth = FH * 0.2;
    c.beginPath(); c.moveTo(fx, fy - FH * 0.52); c.lineTo(fx, fy - FH * 0.74); c.stroke();
    c.lineWidth = FH * 0.065;
    for (const sg of [1, -1]) {
      c.beginPath(); c.moveTo(fx + sg * FH * 0.09, fy - FH * 0.78); c.lineTo(fx + sg * FH * 0.12 - Math.sin(ph) * sg * FH * 0.1, fy - FH * 0.5); c.stroke();
    }
    c.fillStyle = '#0b0c0b';
    c.beginPath(); c.arc(fx, fy - FH * 0.89, FH * 0.075, 0, Math.PI * 2); c.fill();
  }

  // ---------------------------------------------------------------- Aufnahme & Zeichnen
  function capture(src, sw, sh) {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, liveTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);

    head = (head + 1) % LAYERS;
    captures++;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);           // keine Rückkopplung
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, histTex, 0, head);
    gl.viewport(0, 0, HIST_W, HIST_H);
    gl.useProgram(capProg.p);
    gl.uniform1i(capProg.u.uSrc, 0);
    const a = sw / sh, t = 4 / 3;
    let sx = 1, sy = 1;
    if (a > t) sx = t / a; else sy = a / t;
    gl.uniform4f(capProg.u.uCrop, (1 - sx) / 2, (1 - sy) / 2, sx, sy);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, histTex);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  }

  function draw(now) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.useProgram(wallProg.p);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, histTex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, osdTex);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, cellTex);
    const u = wallProg.u, g = geo;
    gl.uniform1i(u.uHist, 1);
    gl.uniform1i(u.uOSD, 2);
    gl.uniform1i(u.uCells, 3);
    gl.uniform2f(u.uRes, W, H);
    gl.uniform2f(u.uGrid, cols, rows);
    gl.uniform1f(u.uTime, now);
    gl.uniform1f(u.uPx, dpr);
    gl.uniform1i(u.uHead, head);
    gl.uniform1i(u.uLayers, LAYERS);
    gl.uniform1i(u.uMode, MODES[mode][1]);
    gl.uniform1f(u.uLod, g.lod);
    gl.uniform1f(u.uLines, g.lines);
    gl.uniform3f(u.uCasing, g.casing[0], g.casing[1], g.casing[2]);
    gl.uniform4f(u.uScreen, g.screen[0], g.screen[1], g.screen[2], g.screen[3]);
    gl.uniform1f(u.uScreenR, g.screenR);
    gl.uniform2f(u.uStrip, g.strip[0], g.strip[1]);
    gl.uniform2f(u.uTop, g.top[0], g.top[1]);
    gl.uniform2f(u.uTileUV, 1 / cols, 1 / rows);
    gl.uniform1f(u.uOsdFrac, TOSD / TH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  let last = performance.now() / 1000;
  function frame(ms) {
    const now = ms / 1000;
    const dt = clamp(now - last, 0, 0.1);
    last = now;

    // Feste Abtastung mit 30 Hz – jede Ringpuffer-Ebene entspricht 1/30 s,
    // egal mit welcher Bildrate Kamera oder Bildschirm laufen.
    if (srcKind !== 'none' && now >= nextCap) {
      nextCap = now - nextCap > 0.1 ? now + 1 / SRC_FPS : nextCap + 1 / SRC_FPS;
      if (srcKind === 'test') {
        drawTest(now);
        capture(testCanvas, 640, 480);
      } else if (video.readyState >= 2 && video.videoWidth > 0) {
        capture(video, video.videoWidth, video.videoHeight);
      }
    }

    update(now, dt);
    const d = new Date();
    if (osdDirty || d.getSeconds() !== osdSecond) {
      osdSecond = d.getSeconds();
      osdDirty = false;
      drawOSD(d);
    }
    uploadCells();
    draw(now);
    requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------- Quellen
  function updateStatus() {}

  function setSource(kind) {
    srcKind = kind;
    nextCap = 0;
    updateStatus();
  }

  const CAM_ERRORS = {
    NotAllowedError: 'Kein Kamerazugriff.',
    SecurityError: 'Kein Kamerazugriff.',
    NotFoundError: 'Keine Kamera gefunden.',
    NotReadableError: 'Kamera belegt.',
  };

  async function startCamera() {
    errEl.hidden = true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showErr(window.isSecureContext ? 'Keine Kamera.' : 'Kamera nur über localhost / https.');
      return;
    }
    startBtn.disabled = true;
    startBtn.textContent = '…';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      });
      video.removeAttribute('src');
      video.loop = false;
      video.srcObject = stream;
      await video.play().catch(() => {});
      const track = stream.getVideoTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          setSource('test');
        });
      }
      setSource('video');
      boot();
    } catch (e) {
      showErr(CAM_ERRORS[e && e.name] || 'Kamera-Fehler.');
    } finally {
      startBtn.disabled = false;
      startBtn.textContent = 'Kamera';
    }
  }

  function boot() {
    if (running) return;
    running = true;
    bootEl.classList.add('gone');
    setTimeout(() => { bootEl.hidden = true; }, 700);
    const now = performance.now() / 1000;
    for (const c of cells) setPower(c, true, now + 0.2 + c.cy * 0.1 + Math.random() * 1.3, rand(0.5, 0.8));
    evTimer = 3;
    poke();
  }

  // ---- Videodatei als Quelle
  const fileIn = $('file');
  let fileUrl = null;
  function stopStream() {
    const st = video.srcObject;
    if (st && st.getTracks) st.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
  async function loadVideo(file) {
    if (!file || !file.type.startsWith('video/')) { showErr('Keine Videodatei.'); return; }
    errEl.hidden = true;
    stopStream();
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    fileUrl = URL.createObjectURL(file);
    video.src = fileUrl;
    video.loop = true;
    video.muted = true;
    try { await video.play(); } catch (e) { showErr('Video lässt sich nicht abspielen.'); return; }
    setSource('video');
    boot();
  }
  fileIn.addEventListener('change', () => { loadVideo(fileIn.files[0]); fileIn.value = ''; });
  $('fileBtn').addEventListener('click', () => fileIn.click());
  window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('drop'); });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('drop');
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadVideo(f);
  });

  startBtn.addEventListener('click', startCamera);
  testBtn.addEventListener('click', () => { errEl.hidden = true; setSource('test'); boot(); });

  // ---------------------------------------------------------------- Bedienung
  function updateButtons() {
    lessBtn.disabled = densityIdx <= 0;
    moreBtn.disabled = densityIdx >= DENSITIES.length - 1;
    modeBtn.textContent = MODES[mode][0];
    delayBtn.textContent = delayOn ? 'Versatz an' : 'Versatz aus';
  }

  function changeDensity(dir) {
    const now = performance.now() / 1000;
    while (densityIdx + dir >= 0 && densityIdx + dir < DENSITIES.length) {
      densityIdx += dir;
      if (layout()) { rebuildCells(now); break; }
    }
    updateButtons();
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      const req = document.documentElement.requestFullscreen;
      if (req) req.call(document.documentElement).catch(() => {});
    } else if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  }

  function act(a) {
    if (a === 'less') changeDensity(-1);
    else if (a === 'more') changeDensity(1);
    else if (a === 'mode') mode = (mode + 1) % MODES.length;
    else if (a === 'delay') { delayOn = !delayOn; osdDirty = true; }
    else if (a === 'fs') toggleFullscreen();
    else if (a === 'file') fileIn.click();
    else if (a === 'cam') startCamera();
    updateButtons();
  }

  function setMenu(open) {
    menu.hidden = !open;
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.classList.toggle('open', open);
  }
  menuBtn.addEventListener('click', (e) => { e.stopPropagation(); setMenu(menu.hidden); poke(); });
  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const b = e.target.closest('button');
    if (b) act(b.dataset.act);
  });
  document.addEventListener('click', () => { if (!menu.hidden) setMenu(false); });

  canvas.addEventListener('click', (e) => {
    if (!running || !menu.hidden) return;
    const cx = Math.floor(e.clientX / (cssW / cols));
    const cy = Math.floor(e.clientY / (cssH / rows));
    const c = cells[cy * cols + cx];
    if (!c) return;
    const now = performance.now() / 1000;
    setPower(c, !c.on, now, c.on ? 0.45 : 0.6);
  });

  window.addEventListener('keydown', (e) => {
    if (!running || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === '+' || k === '=') act('more');
    else if (k === '-' || k === '_') act('less');
    else if (k === 'm') act('mode');
    else if (k === 'v') act('delay');
    else if (k === 'f') act('fs');
    else if (k === 'o') act('file');
    else if (k === 'escape') setMenu(false);
    else return;
    poke();
  });

  // Bedienleiste blendet sich bei Ruhe aus
  let idleTimer = 0;
  function poke() {
    if (!running) return;
    menuBtn.classList.remove('is-hidden');
    document.body.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!menu.hidden || menuBtn.matches(':hover')) { poke(); return; }
      menuBtn.classList.add('is-hidden');
      document.body.classList.add('idle');
    }, 3000);
  }
  window.addEventListener('pointermove', poke);
  window.addEventListener('pointerdown', poke);

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (layout()) rebuildCells(performance.now() / 1000);
    }, 120);
  });

  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => location.reload());

  // ---------------------------------------------------------------- Start
  layout();
  rebuildCells(0);
  updateButtons();
  if (document.fonts && document.fonts.load) {
    document.fonts.load(`24px "VT323"`).then(() => { osdDirty = true; }).catch(() => {});
  }
  requestAnimationFrame(frame);

  // Zum Debuggen in der Konsole
  window.__wall = { get cells() { return cells; }, get grid() { return [cols, rows]; }, get captures() { return captures; }, act };
})();
