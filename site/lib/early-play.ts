/**
 * Captures clicks (and keyboard Enter/Space activations, which fire native `click` on `<button>`)
 * on the server-rendered Play button (`button.kd-play`) before the async homepage bundle hydrates,
 * so an early click right after first paint starts the live demo once React mounts instead of
 * being silently dropped.
 */
export const earlyPlayScript =
  "(function(){if(window.__kyberPlayReady)return;var onClick=function(e){var t=e.target;var el=t&&t.nodeType===1?t:t&&t.parentElement;if(el&&el.closest&&el.closest('button.kd-play'))window.__kyberPlayPending=true;};document.addEventListener('click',onClick,true);window.__kyberClearEarlyPlay=function(){document.removeEventListener('click',onClick,true);};})();";

interface EarlyPlayWindow extends Window {
  __kyberPlayPending?: boolean;
  __kyberPlayReady?: boolean;
  __kyberClearEarlyPlay?: () => void;
}

/**
 * Tears down the pre-hydration Play click listener and returns `true` if the visitor already
 * activated `button.kd-play` before React hydrated.
 */
export function consumeEarlyPlay(): boolean {
  const win = window as EarlyPlayWindow;
  win.__kyberPlayReady = true;
  win.__kyberClearEarlyPlay?.();
  delete win.__kyberClearEarlyPlay;
  if (!win.__kyberPlayPending) return false;
  delete win.__kyberPlayPending;
  return true;
}
