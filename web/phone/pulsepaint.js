// Draws the pulse view's flush: a see-through layer, shaped like the skin
// part of the face mesh, that lies exactly over the camera picture. Only
// drawing here; what to draw is worked out in pulseface.js.
//
// WebGL (the phone's graphics chip) is used for one reason: given an
// opacity at each corner of each mesh triangle, it blends smoothly across
// the triangle, so the flush has no visible region borders.

const VERTEX_SHADER = `
attribute vec2 a_position;  // a mesh corner, in picture pixels
attribute float a_opacity;  // how strong the flush is at that corner (0..1)
uniform vec2 u_size;        // the picture's width and height in pixels
varying float v_opacity;
void main() {
  v_opacity = a_opacity;
  vec2 p = a_position / u_size * 2.0 - 1.0;   // pixels -> WebGL's -1..+1
  gl_Position = vec4(p.x, -p.y, 0.0, 1.0);    // (WebGL's y axis points up)
}`;

const FRAGMENT_SHADER = `
precision mediump float;
uniform vec3 u_tint;        // the flush colour, 0..1
varying float v_opacity;    // blended between the triangle's corners
void main() {
  // "Premultiplied" colour: the browser shows  tint x opacity + video x (1 - opacity).
  gl_FragColor = vec4(u_tint * v_opacity, v_opacity);
}`;

/**
 * canvas: a <canvas> lying over the video. mesh: from buildMesh().
 * Returns { draw, clear }, or null if this browser has no WebGL.
 */
export function createPulsePainter(canvas, mesh) {
  const options = { alpha: true, premultipliedAlpha: true, antialias: true, depth: false, stencil: false };
  const gl = canvas.getContext("webgl", options);
  if (!gl) return null;

  const positions = new Float32Array(mesh.landmarks.length * 2);
  let parts = null; // the compiled program and its buffers; null while the graphics context is lost

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`pulse painter: ${gl.getShaderInfoLog(shader)}`);
    return shader;
  }

  function setUp() {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`pulse painter: ${gl.getProgramInfoLog(program)}`);
    gl.useProgram(program);

    const positionBuffer = gl.createBuffer();
    const position = gl.getAttribLocation(program, "a_position");
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const opacityBuffer = gl.createBuffer();
    const opacity = gl.getAttribLocation(program, "a_opacity");
    gl.bindBuffer(gl.ARRAY_BUFFER, opacityBuffer);
    gl.enableVertexAttribArray(opacity);
    gl.vertexAttribPointer(opacity, 1, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW); // which corners make which triangle: never changes

    gl.disable(gl.BLEND); // one layer, triangles don't overlap: nothing to blend inside the canvas
    gl.clearColor(0, 0, 0, 0); // fully see-through
    parts = {
      positionBuffer, opacityBuffer,
      size: gl.getUniformLocation(program, "u_size"),
      tint: gl.getUniformLocation(program, "u_tint"),
    };
  }

  // iOS can take the graphics context away (app in the background, memory
  // pressure) and hand it back later: then everything must be built again.
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault(); // "we want it back"
    parts = null;
  });
  canvas.addEventListener("webglcontextrestored", setUp);
  setUp();

  function clear() {
    if (!parts) return;
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /**
   * points: every face landmark as [x, y] in picture pixels; width, height:
   * the picture's size; opacity: one value per mesh corner (vertexOpacity());
   * tint: [r, g, b], 0..255.
   */
  function draw(points, width, height, opacity, tint) {
    if (!parts) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    for (let v = 0; v < mesh.landmarks.length; v++) {
      const point = points[mesh.landmarks[v]];
      positions[2 * v] = point[0];
      positions[2 * v + 1] = point[1];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, parts.positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, parts.opacityBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, opacity, gl.DYNAMIC_DRAW);
    gl.uniform2f(parts.size, width, height);
    gl.uniform3f(parts.tint, tint[0] / 255, tint[1] / 255, tint[2] / 255);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_SHORT, 0);
  }

  return { draw, clear };
}
