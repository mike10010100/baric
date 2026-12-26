/**
 * Lightweight, synchronous WebGL2 capability probe matching MapLibre GL JS v5/v6's
 * requirement (`canvas.getContext('webgl2')`).
 *
 * Returns `false` cleanly (never throwing) in browsers where WebGL/WebGL2 is disabled
 * (e.g., LibreWolf, Mullvad, Tor Browser, hardened Firefox with `webgl.disabled=true`
 * or `AllowWebgl2:false`, or blocklisted/headless GPU drivers) so Baric can mount its
 * zero-WebGL interactive 2D radar fallback instead of crashing to a blank page.
 */

let cachedResult: { supported: boolean; reason: string | null } | null = null;

export function detectWebGL2Support(): { supported: boolean; reason: string | null } {
  if (cachedResult) return cachedResult;
  if (typeof document === 'undefined') {
    return { supported: false, reason: 'No DOM document' };
  }
  try {
    const canvas = document.createElement('canvas');
    let creationMsg: string | null = null;
    canvas.addEventListener(
      'webglcontextcreationerror',
      (ev) => {
        const msg = (ev as WebGLContextEvent).statusMessage;
        if (msg) creationMsg = msg;
      },
      { once: true },
    );
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      failIfMajorPerformanceCaveat: false,
    });
    if (!gl) {
      cachedResult = {
        supported: false,
        reason: creationMsg || 'WebGL2 is disabled or unavailable in this browser.',
      };
      return cachedResult;
    }
    // Release the temporary probe context cleanly so we never waste a GPU context slot
    const loseExt = gl.getExtension('WEBGL_lose_context');
    loseExt?.loseContext();
    cachedResult = { supported: true, reason: null };
    return cachedResult;
  } catch (err) {
    cachedResult = {
      supported: false,
      reason: err instanceof Error ? err.message : 'WebGL2 unavailable.',
    };
    return cachedResult;
  }
}
