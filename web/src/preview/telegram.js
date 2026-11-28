// A stand-in for window.Telegram.WebApp, so that the app starts in an ordinary browser.
import { ME } from './data.js';
import { payInvoice } from './api.js';

export function installTelegram() {
  const language = navigator.language?.toLowerCase().startsWith('ru') ? 'ru' : 'en';
  const noop = () => {};
  // Telegram tells the page how tall the phone's status bar is through this variable (see --safe-top).
  // Without it the top edge of the page would look different from a phone.
  document.documentElement.style.setProperty('--tg-safe-area-inset-top', '47px');
  window.Telegram = {
    WebApp: {
      initData: 'preview', // never sent anywhere: the API calls are answered in the browser
      initDataUnsafe: { user: { id: ME.id, first_name: ME.firstName, language_code: language } },
      platform: 'preview',
      version: '8.0',
      isExpanded: true,
      isFullscreen: false,
      isVersionAtLeast: () => true,
      ready: noop,
      expand: noop,
      requestFullscreen: noop,
      onEvent: noop,
      offEvent: noop,
      requestWriteAccess: () => console.debug('[preview] requestWriteAccess'),
      openInvoice: (url, callback) => {
        payInvoice(url);
        setTimeout(() => callback('paid'), 300);
      },
      setHeaderColor: noop,
      setBackgroundColor: noop,
      setBottomBarColor: noop,
      // Phones vibrate, browsers do not: the console shows what would have happened.
      HapticFeedback: {
        impactOccurred: (style) => console.debug(`[preview] haptic: impact ${style}`),
        notificationOccurred: (type) => console.debug(`[preview] haptic: ${type}`),
        selectionChanged: () => console.debug('[preview] haptic: selection'),
      },
    },
  };
}
