// Phone app only: exposes background GPS, voice and screen control to app.js as window.nativeNav.
// Bundled into www/native.js by build/build-app.mjs; the website never loads it.
import { registerPlugin, Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { KeepAwake } from '@capacitor-community/keep-awake';
import { TextToSpeech } from '@capacitor-community/text-to-speech';

const BackgroundGeolocation = registerPlugin('BackgroundGeolocation');
const ignore = () => {};

if (Capacitor.isNativePlatform()) {
  window.nativeNav = {
    // Calls onPos with a browser-style position, even with the screen locked. Returns a stop function.
    watchPosition(onPos, onErr) {
      let stopped = false;
      const id = BackgroundGeolocation.addWatcher({
        backgroundTitle: 'Navigating',
        backgroundMessage: 'Giving directions for your practice route.',
        requestPermissions: true,
        stale: false,
        distanceFilter: 0,
      }, (loc, err) => {
        if (stopped) return;
        if (err) { onErr({ code: err.code === 'NOT_AUTHORIZED' ? 1 : 2 }); return; }
        if (!loc) return;
        onPos({
          coords: { longitude: loc.longitude, latitude: loc.latitude, accuracy: loc.accuracy, speed: loc.speed, heading: loc.bearing },
          timestamp: loc.time,
        });
      });
      id.catch(() => { if (!stopped) onErr({ code: 2 }); });
      return () => {
        stopped = true;
        id.then((i) => BackgroundGeolocation.removeWatcher({ id: i })).catch(ignore);
      };
    },
    openSettings: () => BackgroundGeolocation.openSettings().catch(ignore),
    speak: (text) => TextToSpeech.speak({ text, lang: 'en-GB' })
      .catch(() => TextToSpeech.speak({ text, lang: 'en-US' })).catch(ignore),
    stopSpeaking: () => TextToSpeech.stop().catch(ignore),
    keepAwake: () => KeepAwake.keepAwake().catch(ignore),
    allowSleep: () => KeepAwake.allowSleep().catch(ignore),
    // Android back button. The handler returns false when there is nothing left to go back to.
    onBack: (handler) => { App.addListener('backButton', () => { if (!handler()) App.minimizeApp().catch(ignore); }); },
  };
}
