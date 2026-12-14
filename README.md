# Mobile Camera

A simple camera for iPhone and Android that runs as a web page on GitHub Pages:
https://jamalxcode.github.io/mobilecamera/

- 3:4 frame (4:3 in landscape); the saved photo is exactly what the viewfinder shows
- Zoom: pinch, slider, or 1×/2×/3×/5× (real camera zoom where the browser allows it, cropping beyond that)
- Tap to focus, exposure slider, flashlight (Android Chrome), grid
- Full-resolution photos on Android Chrome; video-frame photos on iPhone
- Photos are kept on the device until deleted; save one or all to Photos through the share sheet
- Camera restarts by itself after switching apps or locking the phone
- Add to Home Screen for a full-screen app

## Adding effects

Effects are short GPU (GLSL) snippets in `effects.js`. They run in the viewfinder and in saved photos.
Add one there and call `setEffect('name')`.
