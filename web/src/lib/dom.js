// Helpers for HTML templates. Markup lives in src/templates/*.html (imported with `?raw`); this file
// only clones it, fills in text and wires nothing else. Templates may use:
//   data-ref="name"        found with refs(root)
//   data-i18n="key"        text content from t(key), refreshed by translate()
//   data-i18n-label="key"  aria-label and title from t(key), for icon-only buttons
//   data-icon="name"       replaced by the Lucide icon; data-size sets its size
// Dynamic text is always assigned with textContent: names and titles are user-controlled.

import { t } from './i18n.js';
import { icon } from './icons.js';
import { reduceMotion } from './preferences.js';

// Spring-like ease with a small overshoot, and a plain decelerating ease for fades.
export const SPRING = 'cubic-bezier(0.32, 1.28, 0.5, 1)';
export const EASE_OUT = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

// Animations skipped when the user chose simplified ones, or the system asks for less motion.
export { reduceMotion };

/** Apply `data-i18n` and `data-i18n-label` below `root`; safe to call again after a language change. */
export function translate(root) {
  for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of root.querySelectorAll('[data-i18n-label]')) {
    const text = t(node.dataset.i18nLabel);
    node.setAttribute('aria-label', text);
    node.title = text;
  }
}

function hydrate(root) {
  // The markup comes from our own templates, never from user data.
  for (const node of root.querySelectorAll('[data-icon]')) {
    node.replaceWith(icon(node.dataset.icon, Number(node.dataset.size) || 22));
  }
  translate(root);
  return root;
}

/** Drop comments and the whitespace between tags, so a template gives the same DOM as markup written without it. */
function clean(content) {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_TEXT);
  const drop = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.COMMENT_NODE || !n.data.trim()) drop.push(n);
  }
  for (const n of drop) n.remove();
}

/** For a file with one screen: returns a function that gives a fresh DocumentFragment each call. */
export function page(source) {
  const tpl = document.createElement('template');
  tpl.innerHTML = source.trim();
  clean(tpl.content);
  return () => hydrate(tpl.content.cloneNode(true));
}

/**
 * For a file of `<template id="...">` blocks: returns `make(id)`, a fresh copy of that block. A block
 * with one root element gives that element; a block with several roots gives a DocumentFragment.
 */
export function parts(source) {
  const holder = document.createElement('div');
  holder.innerHTML = source;
  const byId = new Map([...holder.querySelectorAll('template')].map((tpl) => [tpl.id, tpl]));
  for (const tpl of byId.values()) clean(tpl.content);
  return (id) => {
    const tpl = byId.get(id);
    if (!tpl) throw new Error(`Unknown template: ${id}`);
    const copy = tpl.content.cloneNode(true);
    return hydrate(copy.childElementCount === 1 ? copy.firstElementChild : copy);
  };
}

/**
 * The elements of a template copy by their `data-ref` name, the root included. The attribute is
 * removed once read, so the page carries no trace of it: call this once per copy.
 */
export function refs(root) {
  const out = {};
  const nodes = [...root.querySelectorAll('[data-ref]')];
  if (root.dataset?.ref) nodes.unshift(root);
  for (const node of nodes) {
    out[node.dataset.ref] = node;
    node.removeAttribute('data-ref');
  }
  return out;
}

/** Fade a freshly shown element in, with a small lift; skipped for reduced motion. */
export function enter(node, { from = 'up' } = {}) {
  if (reduceMotion()) return;
  if (from === 'game') {
    // Into a match: the table rises into place and settles with a soft spring.
    node.animate(
      [
        { opacity: 0, transform: 'translateY(32px) scale(0.94)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 560, easing: SPRING },
    );
    return;
  }
  const start = from === 'scale' ? 'scale(0.97)' : `translateY(${from === 'up' ? 10 : 0}px)`;
  node.animate([{ opacity: 0, transform: start }, { opacity: 1, transform: 'none' }], {
    duration: 320,
    easing: EASE_OUT,
  });
}
