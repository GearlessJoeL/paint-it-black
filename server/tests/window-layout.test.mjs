import assert from 'node:assert/strict';
import test from 'node:test';
import { computeTexWindowUpdate } from '../../extension/preview/window-layout.js';

test('expands a normal popup horizontally and recenters within screen margins', () => {
  const result = computeTexWindowUpdate({
    open: true,
    windowInfo: { type: 'popup', state: 'normal', width: 820, left: 310 },
    screenBounds: { availLeft: 0, availWidth: 1440 },
    savedBounds: null,
  });

  // 820 + 520 = 1340 (>= 1320, <= 1480, <= 1440 - 32 = 1408)
  // rawLeft = 310 - (1340 - 820) / 2 = 310 - 260 = 50
  assert.deepEqual(result, {
    update: { width: 1340, left: 50 },
    savedBounds: { width: 820, left: 310 },
  });
});

test('clamps left position when expanding near right edge of primary or secondary monitor', () => {
  const primaryRightEdge = computeTexWindowUpdate({
    open: true,
    windowInfo: { type: 'popup', state: 'normal', width: 820, left: 600 },
    screenBounds: { availLeft: 0, availWidth: 1440 },
    savedBounds: null,
  });
  // maxLeft = 0 + 1440 - 1340 - 16 = 84
  assert.deepEqual(primaryRightEdge, {
    update: { width: 1340, left: 84 },
    savedBounds: { width: 820, left: 600 },
  });

  const rightSecondaryMonitor = computeTexWindowUpdate({
    open: true,
    windowInfo: { type: 'popup', state: 'normal', width: 820, left: 2050 },
    screenBounds: { availLeft: 1440, availWidth: 1920 },
    savedBounds: null,
  });
  // rawLeft = 2050 - 260 = 1790, minLeft = 1456, maxLeft = 1440 + 1920 - 1340 - 16 = 2004
  assert.deepEqual(rightSecondaryMonitor, {
    update: { width: 1340, left: 1790 },
    savedBounds: { width: 820, left: 2050 },
  });

  const leftSecondaryMonitor = computeTexWindowUpdate({
    open: true,
    windowInfo: { type: 'popup', state: 'normal', width: 820, left: -1900 },
    screenBounds: { availLeft: -1920, availWidth: 1920 },
    savedBounds: null,
  });
  // rawLeft = -1900 - 260 = -2160 -> clamped to minLeft = -1920 + 16 = -1904
  assert.deepEqual(leftSecondaryMonitor, {
    update: { width: 1340, left: -1904 },
    savedBounds: { width: 820, left: -1900 },
  });
});

test('clamps expanded width on narrower screens', () => {
  const result = computeTexWindowUpdate({
    open: true,
    windowInfo: { type: 'popup', state: 'normal', width: 760, left: 120 },
    screenBounds: { availLeft: 0, availWidth: 1200 },
    savedBounds: null,
  });
  // maxAvailWidth = 1200 - 32 = 1168
  // rawLeft = 120 - (1168 - 760) / 2 = -84 -> clamped to 16
  assert.deepEqual(result, {
    update: { width: 1168, left: 16 },
    savedBounds: { width: 760, left: 120 },
  });
});

test('no-ops when already wider than target, non-popup, or non-normal window state', () => {
  assert.deepEqual(
    computeTexWindowUpdate({
      open: true,
      windowInfo: { type: 'popup', state: 'normal', width: 1500, left: 40 },
      screenBounds: { availLeft: 0, availWidth: 1920 },
      savedBounds: null,
    }),
    { update: null, savedBounds: null },
  );

  assert.deepEqual(
    computeTexWindowUpdate({
      open: true,
      windowInfo: { type: 'normal', state: 'normal', width: 820, left: 100 },
      screenBounds: { availLeft: 0, availWidth: 1920 },
      savedBounds: null,
    }),
    { update: null, savedBounds: null },
  );

  assert.deepEqual(
    computeTexWindowUpdate({
      open: true,
      windowInfo: { type: 'popup', state: 'maximized', width: 1440, left: 0 },
      screenBounds: { availLeft: 0, availWidth: 1440 },
      savedBounds: null,
    }),
    { update: null, savedBounds: null },
  );
});

test('restores saved bounds (clamped) and clears savedBounds when closing TeX mode', () => {
  const restored = computeTexWindowUpdate({
    open: false,
    windowInfo: { type: 'popup', state: 'normal', width: 1340, left: 50 },
    screenBounds: { availLeft: 0, availWidth: 1440 },
    savedBounds: { width: 820, left: 310 },
  });
  assert.deepEqual(restored, {
    update: { width: 820, left: 310 },
    savedBounds: null,
  });

  const clampedRestore = computeTexWindowUpdate({
    open: false,
    windowInfo: { type: 'popup', state: 'normal', width: 1168, left: 16 },
    screenBounds: { availLeft: 0, availWidth: 1000 },
    savedBounds: { width: 820, left: 500 },
  });
  // maxLeft = 1000 - 820 - 16 = 164
  assert.deepEqual(clampedRestore, {
    update: { width: 820, left: 164 },
    savedBounds: null,
  });
});

test('closing TeX mode without savedBounds is a no-op', () => {
  const result = computeTexWindowUpdate({
    open: false,
    windowInfo: { type: 'popup', state: 'normal', width: 1340, left: 50 },
    screenBounds: { availLeft: 0, availWidth: 1440 },
    savedBounds: null,
  });
  assert.deepEqual(result, { update: null, savedBounds: null });
});
