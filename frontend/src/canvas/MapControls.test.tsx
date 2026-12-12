import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { centerOn, fitAll, initialCamera, useCameraViews, viewportRect } from './camera-views.js';

it('frames negative and distant bounds without clipping at the manual minimum zoom', () => {
  const size = { width: 800, height: 600 };
  const camera = fitAll(
    [
      { x: -15000, y: -5000, width: 100, height: 200 },
      { x: 29000, y: 4000, width: 400, height: 300 },
    ],
    size,
  );
  const rect = viewportRect(camera, size);
  expect(camera.zoom).toBeLessThan(0.1);
  expect(rect.x).toBeLessThan(-15000);
  expect(rect.x + rect.width).toBeGreaterThan(29400);
  expect(rect.y).toBeLessThan(-5000);
  expect(rect.y + rect.height).toBeGreaterThan(4300);
  expect(fitAll([], size)).toEqual(initialCamera);
});
it('ignores malformed views and flushes a rapid camera change before switching boards', () => {
  const key = 'atlasdesk.camera.invalid';
  localStorage.setItem(key, JSON.stringify({ zoom: 0, offset: { x: 1, y: 1 } }));
  localStorage.setItem(key + '.views', '[null,{"name":"bad","camera":{}}]');
  const first = renderHook(() => useCameraViews('invalid'));
  expect(first.result.current.camera).toEqual(initialCamera);
  expect(first.result.current.views).toEqual([]);
  const camera = centerOn({ x: -72, y: 115 }, 0.8, { width: 900, height: 620 });
  act(() => first.result.current.setCamera(camera));
  first.unmount();
  const again = renderHook(() => useCameraViews('invalid'));
  expect(again.result.current.camera).toEqual(camera);
  again.unmount();
  localStorage.removeItem(key);
  localStorage.removeItem(key + '.views');
});
