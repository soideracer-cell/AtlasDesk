import { enclosingRect, type BoardState, type Camera, type Rect } from '@atlasdesk/shared';
import { memo, useMemo, useRef, useState } from 'react';
import { centerOn, fitAll, viewportRect, type useCameraViews } from './camera-views.js';

const MapShapes = memo(function MapShapes({ board }: { board: BoardState }) {
  return (
    <>
      {board.zones.map((z) => (
        <rect
          key={z.id}
          x={z.x}
          y={z.y}
          width={z.width}
          height={z.height}
          fill="#223e51"
          stroke="#5787a0"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {board.nodes.map((c) => (
        <rect key={c.id} x={c.x} y={c.y} width={c.width} height={c.height} fill="#8da9be" />
      ))}
    </>
  );
});

export function MapControls({
  board,
  state,
  size,
  jump,
  disabled,
}: {
  board: BoardState;
  state: ReturnType<typeof useCameraViews>;
  size: Pick<Rect, 'width' | 'height'>;
  jump: (camera: Camera) => void;
  disabled: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const { camera, views, previous, temporary, update } = state;
  const objects = useMemo(() => [...board.zones, ...board.nodes], [board]);
  const bounds = useMemo(
    () => (objects.length ? enclosingRect(objects[0]!, objects.slice(1)) : null),
    [objects],
  );
  const visible = viewportRect(camera, size);
  const area = bounds ? enclosingRect(bounds, [visible]) : visible;
  const label = name.trim();
  const duplicate = views.some((v) => v.name === label);
  return (
    <div className="map-controls" ref={panel}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        小地图
      </button>
      {open && (
        <fieldset disabled={disabled} aria-label="视角导航">
          <svg
            role="img"
            aria-label="画布小地图"
            viewBox={[area.x, area.y, area.width || 1, area.height || 1].join(' ')}
            onClick={(event) => {
              const matrix = event.currentTarget.getScreenCTM();
              if (!matrix || disabled) return;
              const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(
                matrix.inverse(),
              );
              if (
                point.x < area.x ||
                point.y < area.y ||
                point.x > area.x + area.width ||
                point.y > area.y + area.height
              )
                return;
              if (size.width < 600) setOpen(false);
              jump(centerOn(point, camera.zoom, size));
            }}
          >
            <MapShapes board={board} />
            <rect
              className="map-viewport"
              x={visible.x}
              y={visible.y}
              width={visible.width}
              height={visible.height}
              fill="#49e2d729"
              stroke="#79f7df"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          <div>
            <button
              type="button"
              onClick={() => {
                const narrow = size.width < 600;
                if (narrow) setOpen(false);
                const reserved = narrow ? 0 : (panel.current?.offsetWidth ?? 0) + 16;
                jump(fitAll(objects, { width: size.width - reserved, height: size.height - 56 }));
              }}
            >
              显示全部
            </button>
            <button type="button" disabled={!previous} onClick={() => previous && jump(previous)}>
              返回上个视角
            </button>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!label || duplicate) return;
              update([...views, { name: label, camera }]);
              setName('');
            }}
          >
            <input
              aria-label="视角名称"
              placeholder="常用视角名称"
              maxLength={48}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button type="submit" disabled={!label || duplicate}>
              保存视角
            </button>
          </form>
          {duplicate && <span>请换一个视角名称。</span>}
          {temporary && <span>本机存储不可用，视角仅在当前页面有效。</span>}
          {views.map((view) => (
            <div key={view.name}>
              <button type="button" title={view.name} onClick={() => jump(view.camera)}>
                {view.name}
              </button>
              <button
                type="button"
                aria-label={'移除视角 ' + view.name}
                onClick={() => update(views.filter((v) => v !== view))}
              >
                ×
              </button>
            </div>
          ))}
        </fieldset>
      )}
    </div>
  );
}
