# Mobile Camera

A simple camera for iPhone and Android that runs as a web page on GitHub Pages:
https://jamalxcode.github.io/mobilecamera/

- 3:4 frame (4:3 in landscape); the saved photo is exactly what the viewfinder shows
- Zoom: pinch, slider, or presets; 0.5× ultra wide and telephoto lenses where the phone lists them
- Photo and video modes (swipe or tap PHOTO / VIDEO); videos record with sound as MP4 where supported
- Live labels for people, cars and 78 other kinds of object (runs on the phone; the model is hosted in this repo and the page is blocked from contacting any other server)
- Tap to focus, exposure slider, flashlight (Android Chrome), grid
- Full-resolution photos on Android Chrome; video-frame photos on iPhone
- Photos are kept on the device until deleted; save one or all to Photos through the share sheet
- Camera restarts by itself after switching apps or locking the phone
- Opens straight into the camera once allowed; works offline after the first visit
- Add to Home Screen for a full-screen app (on iPhone this also stops Safari clearing kept photos)

## Adding effects

Effects are short GPU (GLSL) snippets in `effects.js`. They run in the viewfinder and in saved photos.
Add one there and call `setEffect('name')`.
