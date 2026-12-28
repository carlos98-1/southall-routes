# Southall Test Routes

Turn-by-turn practice for Southall driving test routes. The website and the phone app share the same code:
`index.html`, `app.js`, `style.css` and `routes.json`.

## Phone app

The app adds GPS and voice that carry on with the screen locked (`native/native.js`). Needs Node 24.

After changing the website files, rebuild with:

- **Android:** `npm ci`, then `npm run android:apk` (needs JDK 21 and the Android SDK). The app file is
  `android/app/build/outputs/apk/debug/app-debug.apk`.
- **iPhone:** `npm ci`, then `npm run build:app` and `npx cap open ios` on a Mac with Xcode. Pick your Apple ID under
  Signing & Capabilities, then press Run.

`www/` is generated, so don't edit it.
