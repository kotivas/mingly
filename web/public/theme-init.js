// Apply the saved theme and animation setting before first paint to avoid a flash.
// A separate file (not inline) so that the Content-Security-Policy can forbid inline scripts.
try {
  var saved = localStorage.getItem('mingly.theme');
  document.documentElement.dataset.theme =
    saved === 'dark' || saved === 'light' ? saved : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  var motion = localStorage.getItem('mingly.motion');
  document.documentElement.dataset.motion =
    motion === 'full' || motion === 'reduced' ? motion : matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduced' : 'full';
} catch (e) {}
// The page language before the app starts, so a screen reader does not read English in Russian.
try {
  var lang = localStorage.getItem('mingly.lang');
  if (lang !== 'ru' && lang !== 'en') lang = (navigator.language || 'ru').slice(0, 2).toLowerCase() === 'ru' ? 'ru' : 'en';
  document.documentElement.lang = lang;
} catch (e) {}
