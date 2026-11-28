// Repainting after a language change. Each screen registers what it has to redraw when it is loaded;
// app.js runs them all (`repaintLanguage`), so a new screen only has to register itself.

const painters = [];

/** Register `paint`, to run after every language change. Painters run in registration order. */
export function onLanguage(paint) {
  painters.push(paint);
}

export function repaintLanguage() {
  for (const paint of painters) paint();
}
