// Effects are small pieces of GLSL that run on the GPU for every pixel,
// in the viewfinder and in saved photos alike.
//
// Available inside an effect:
//   c        vec4   the current pixel colour (edit c.rgb)
//   uv       vec2   where this pixel comes from in the camera image (0..1)
//   px(uv)   vec4   read any other camera pixel, e.g. px(uv + vec2(0.01, 0.0))
//   uTime    float  seconds since start (for animated effects)
//   uRes     vec2   output size in pixels
//
// To add one: put a new entry below, then call setEffect('name') (e.g. from a button).
window.EFFECTS = {
  none: '',
  // Examples, ready to use:
  mono:  'c.rgb = vec3(dot(c.rgb, vec3(0.299, 0.587, 0.114)));',
  sepia: 'float g = dot(c.rgb, vec3(0.299, 0.587, 0.114)); c.rgb = vec3(g * 1.07, g * 0.74, g * 0.43);',
};
window.CURRENT_EFFECT = 'none';
