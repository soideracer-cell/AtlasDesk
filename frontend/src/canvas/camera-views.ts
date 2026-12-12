import {
  MAX_AXIS,
  MAX_BOX_SIZE,
  enclosingRect,
  screenToWorld,
  type Camera,
  type Point,
  type Rect,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';

type Size = Pick<Rect, 'width' | 'height'>;
export const initialCamera: Camera = { offset: { x: 0, y: 0 }, zoom: 1 };
export function viewportRect(camera: Camera, size: Size): Rect {
  return {
    ...screenToWorld({ x: 0, y: 0 }, camera),
    width: size.width / camera.zoom,
    height: size.height / camera.zoom,
  };
}
export function centerOn(point: Point, zoom: number, size: Size): Camera {
  return {
    zoom,
    offset: { x: size.width / 2 - point.x * zoom, y: size.height / 2 - point.y * zoom },
  };
}
export function fitAll(rectangles: readonly Rect[], size: Size): Camera {
  if (!rectangles.length) return initialCamera;
  const bounds = enclosingRect(rectangles[0]!, rectangles.slice(1));
  const scale = Math.min(
    1,
    Math.max(1, size.width - 48) / bounds.width,
    Math.max(1, size.height - 48) / bounds.height,
  );
  return centerOn({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }, scale, size);
}
function validCamera(value: unknown): value is Camera {
  if (
    !value ||
    typeof value !== 'object' ||
    !('zoom' in value) ||
    typeof value.zoom !== 'number' ||
    !(value.zoom >= 1 / (2 * MAX_AXIS + MAX_BOX_SIZE) && value.zoom <= 4) ||
    !('offset' in value)
  )
    return false;
  const point = value.offset;
  return (
    !!point &&
    typeof point === 'object' &&
    'x' in point &&
    'y' in point &&
    Number.isFinite(point.x) &&
    Number.isFinite(point.y)
  );
}
function load(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}
function save(key: string, data: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}
type NamedView = { name: string; camera: Camera };
function isView(value: unknown): value is NamedView {
  return (
    !!value &&
    typeof value === 'object' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'camera' in value &&
    validCamera(value.camera)
  );
}
export function useCameraViews(boardId: string) {
  const key = 'atlasdesk.camera.' + boardId;
  const [camera, setCamera] = useState(() => {
    const last = load(key);
    return validCamera(last) ? last : initialCamera;
  });
  const [previous, remember] = useState<Camera | null>(null);
  const [views, setViews] = useState<NamedView[]>(() => {
    const list = load(key + '.views');
    return Array.isArray(list) ? list.filter(isView) : [];
  });
  const [temporary, setTemporary] = useState(false);
  const latest = useRef(camera);
  useEffect(() => {
    latest.current = camera;
    const timer = window.setTimeout(() => save(key, camera), 300);
    return () => window.clearTimeout(timer);
  }, [camera, key]);
  useEffect(() => {
    function persist() {
      save(key, latest.current);
    }
    window.addEventListener('pagehide', persist);
    return () => {
      persist();
      window.removeEventListener('pagehide', persist);
    };
  }, [key]);
  function update(next: NamedView[]) {
    setTemporary(!save(key + '.views', next));
    setViews(next);
  }
  return { camera, setCamera, previous, remember, views, temporary, update };
}
