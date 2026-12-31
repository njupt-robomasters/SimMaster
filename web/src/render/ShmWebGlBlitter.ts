import { cancelWebGlRelease, releaseWebGlContext } from './WebGlContextRelease';

const VERT_SRC = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uFrameTex;
uniform float uSwapBR;
out vec4 fragColor;
void main() {
  vec4 c = texture(uFrameTex, vUv);
  fragColor = uSwapBR > 0.5 ? vec4(c.b, c.g, c.r, 1.0) : vec4(c.r, c.g, c.b, 1.0);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

interface BlitResources {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  texture: WebGLTexture;
  swap: WebGLUniformLocation | null;
}

function createResources(gl: WebGL2RenderingContext): BlitResources {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
  const program = gl.createProgram();
  const vao = gl.createVertexArray();
  const texture = gl.createTexture();
  try {
    if (!vertex || !fragment || !program || !vao || !texture) {
      throw new Error('Failed to allocate WebGL2 shared frame resources');
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('Failed to link WebGL2 shared frame shader');
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    return { program, vao, texture, swap: gl.getUniformLocation(program, 'uSwapBR') };
  } catch (err) {
    if (texture) gl.deleteTexture(texture);
    if (vao) gl.deleteVertexArray(vao);
    if (program) gl.deleteProgram(program);
    throw err;
  } finally {
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
  }
}

/** The renderer owns the GL objects. Preload may only upload into the currently bound texture. */
export class ShmWebGlBlitter {
  private resources: BlitResources | null;
  private width = 0;
  private height = 0;
  private swap = false;

  static create(canvas: HTMLCanvasElement, replay: () => void): ShmWebGlBlitter | null {
    const gl = canvas.getContext?.('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: false, powerPreference: 'high-performance',
    });
    if (!gl || typeof gl.createShader !== 'function') return null;
    const blitter = new ShmWebGlBlitter(canvas, gl, replay);
    cancelWebGlRelease(canvas);
    return blitter;
  }

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly gl: WebGL2RenderingContext,
    private readonly replay: () => void,
  ) {
    this.resources = gl.isContextLost?.() ? null : createResources(gl);
    canvas.addEventListener?.('webglcontextlost', this.onLost);
    canvas.addEventListener?.('webglcontextrestored', this.onRestored);
  }

  private readonly onLost = (event: Event): void => {
    event.preventDefault();
    // The old program, VAO and texture are all invalid, even after restoration.
    this.resources = null;
    this.width = this.height = 0;
  };

  private readonly onRestored = (): void => {
    if (this.resources || this.gl.isContextLost?.()) return;
    this.resources = createResources(this.gl);
    this.replay();
  };

  get ready(): boolean {
    return this.resources !== null && !this.gl.isContextLost?.();
  }

  /** Bind synchronously before entering preload. No frame bytes or GL handles cross worlds. */
  beginUpload(replayIfNoNew: boolean): { replayIfNoNew: boolean; textureWidth: number; textureHeight: number } | null {
    if (!this.ready) return null;
    this.gl.activeTexture(this.gl.TEXTURE0);
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.resources!.texture);
    return { replayIfNoNew, textureWidth: this.width, textureHeight: this.height };
  }

  /** A null byte buffer reuses a texture filled by preload or the last complete frame. */
  present(
    bytes: Uint8Array | VideoFrame | null, width: number, height: number, swap: boolean,
    canvasWidth: number, canvasHeight: number,
  ): void {
    const { gl, canvas, resources } = this;
    if (!resources) return;
    if (canvas.width !== canvasWidth || canvas.height !== canvasHeight) {
      canvas.width = canvasWidth;
      canvas.height = canvasHeight;
    }

    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, resources.texture);
    if (bytes && !ArrayBuffer.isView(bytes)) {
      // Import the decoder's surface directly, without a JS pixel buffer.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    } else if (bytes) {
      if (width !== this.width || height !== this.height) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      }
    }
    this.width = width;
    this.height = height;
    this.swap = swap;
    gl.useProgram(resources.program);
    if (resources.swap !== null) gl.uniform1f(resources.swap, swap ? 1.0 : 0.0);
    gl.bindVertexArray(resources.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  freeze(target: HTMLCanvasElement, width: number, height: number): boolean {
    if (!this.ready || this.width <= 0 || this.height <= 0) return false;
    try {
      // preserveDrawingBuffer is disabled. Draw immediately before the synchronous readback.
      this.present(null, this.width, this.height, this.swap, width, height);
      if (target.width !== width || target.height !== height) {
        target.width = width;
        target.height = height;
      }
      const ctx = target.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(this.canvas, 0, 0, width, height);
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    const { canvas, gl, resources } = this;
    canvas.removeEventListener?.('webglcontextlost', this.onLost);
    canvas.removeEventListener?.('webglcontextrestored', this.onRestored);
    if (resources && !gl.isContextLost?.()) {
      gl.deleteTexture(resources.texture);
      gl.deleteVertexArray(resources.vao);
      gl.deleteProgram(resources.program);
      releaseWebGlContext(canvas, () => {
        if (!gl.isContextLost?.()) gl.getExtension?.('WEBGL_lose_context')?.loseContext();
      });
    }
    this.resources = null;
  }
}
