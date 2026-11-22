// Two device settings: vibration (on or off) and animations (full or simplified). Both are stored in
// localStorage; with nothing stored, vibration is on and animations follow the system's reduce-motion setting.

const HAPTICS_KEY = 'mingly.haptics'; // 'off' when switched off
const MOTION_KEY = 'mingly.motion'; // 'full' or 'reduced' when chosen
// The same keys are read by the inline script in index.html before first paint.

const systemReduced = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

function read(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Without storage the choice lasts until the app closes.
  }
}

let hapticsOn = read(HAPTICS_KEY) !== 'off';
let motionChoice = ['full', 'reduced'].includes(read(MOTION_KEY)) ? read(MOTION_KEY) : null;

export const hapticsEnabled = () => hapticsOn;

export function setHaptics(on) {
  hapticsOn = on;
  write(HAPTICS_KEY, on ? null : 'off');
}

/** 'full' or 'reduced': the choice, or the system's setting when none was made. */
export const motionMode = () => motionChoice ?? (systemReduced?.matches ? 'reduced' : 'full');

/** True when animations should be skipped or kept short. CSS reads the same state from `data-motion`. */
export const reduceMotion = () => motionMode() === 'reduced';

function applyMotion() {
  document.documentElement.dataset.motion = motionMode();
}

export function setMotion(mode) {
  motionChoice = mode;
  write(MOTION_KEY, mode);
  applyMotion();
}

/** Mirror the motion setting on <html> and follow the system while no choice was made. */
export function initPreferences() {
  applyMotion();
  systemReduced?.addEventListener?.('change', () => {
    if (motionChoice === null) applyMotion();
  });
}
