export const TEX_EXPAND_DELTA = 520;
export const TEX_MIN_WIDTH = 1320;
export const TEX_MAX_WIDTH = 1480;
export const SCREEN_MARGIN = 16;

function clampHorizontalPosition({ left, width, availLeft, availWidth }) {
  if (typeof left !== 'number' || !Number.isFinite(left)) return undefined;
  const minLeft = availLeft + SCREEN_MARGIN;
  const maxLeft = Math.max(minLeft, availLeft + availWidth - width - SCREEN_MARGIN);
  return Math.min(maxLeft, Math.max(minLeft, left));
}

/**
 * Compute chrome.windows.update bounds when toggling two-column TeX editor + PDF viewer mode.
 * Returns `{ update, savedBounds }`.
 */
export function computeTexWindowUpdate({ open, windowInfo, screenBounds, savedBounds }) {
  if (
    !windowInfo ||
    windowInfo.type !== 'popup' ||
    windowInfo.state !== 'normal' ||
    typeof windowInfo.width !== 'number' ||
    !Number.isFinite(windowInfo.width)
  ) {
    return { update: null, savedBounds: savedBounds ?? null };
  }

  const availLeft = Number.isFinite(screenBounds?.availLeft) ? screenBounds.availLeft : 0;
  const availWidth =
    Number.isFinite(screenBounds?.availWidth) && screenBounds.availWidth > 0
      ? screenBounds.availWidth
      : 1440;
  const maxAvailWidth = Math.max(520, availWidth - SCREEN_MARGIN * 2);

  if (open === true) {
    const desiredWidth = Math.min(
      TEX_MAX_WIDTH,
      Math.max(windowInfo.width + TEX_EXPAND_DELTA, TEX_MIN_WIDTH),
    );
    const nextWidth = Math.min(maxAvailWidth, desiredWidth);
    if (windowInfo.width >= nextWidth) {
      return { update: null, savedBounds: savedBounds ?? null };
    }

    const rawLeft =
      typeof windowInfo.left === 'number' && Number.isFinite(windowInfo.left)
        ? Math.round(windowInfo.left - (nextWidth - windowInfo.width) / 2)
        : undefined;
    const nextLeft = clampHorizontalPosition({
      left: rawLeft,
      width: nextWidth,
      availLeft,
      availWidth,
    });

    const update = typeof nextLeft === 'number' ? { width: nextWidth, left: nextLeft } : { width: nextWidth };
    const nextSaved = savedBounds || { width: windowInfo.width, left: windowInfo.left };
    return { update, savedBounds: nextSaved };
  }

  if (!savedBounds || typeof savedBounds.width !== 'number' || !Number.isFinite(savedBounds.width)) {
    return { update: null, savedBounds: null };
  }

  const restoreWidth = Math.min(maxAvailWidth, Math.max(520, savedBounds.width));
  const restoreLeft = clampHorizontalPosition({
    left: savedBounds.left,
    width: restoreWidth,
    availLeft,
    availWidth,
  });

  const update = typeof restoreLeft === 'number'
    ? { width: restoreWidth, left: restoreLeft }
    : { width: restoreWidth };
  return { update, savedBounds: null };
}
