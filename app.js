import { BRAND, formatPageTitle } from './app-core.js';

document.title = formatPageTitle(document.body.dataset.appTitle || document.title);
for (const el of document.querySelectorAll('[data-brand]')) el.textContent = BRAND;

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
