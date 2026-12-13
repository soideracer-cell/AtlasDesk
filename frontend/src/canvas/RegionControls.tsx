import type { BoardState, CanvasNode, RegionSettings, Zone, ZoneGroup } from '@atlasdesk/shared';
import EmojiPicker from './EmojiPicker.js';
import { useState } from 'react';

type RegionSummary = {
  total: number;
  kinds: Record<CanvasNode['kind'], number>;
  updatedAt?: string;
};
const kindLabels = { markdown: '便签', image: '图片', link: '网站', file: '附件' } as const;
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

export function regionSummaries(board: BoardState) {
  function empty(updatedAt?: string): RegionSummary {
    return { total: 0, kinds: { markdown: 0, image: 0, link: 0, file: 0 }, updatedAt };
  }
  const zones = new Map(board.zones.map(({ id }) => [id, empty(board.regionActivity?.zones[id])]));
  for (const { zoneId, kind } of board.nodes) {
    const summary = zoneId && zones.get(zoneId);
    if (!summary) continue;
    summary.total++;
    summary.kinds[kind]++;
  }
  const groups = new Map(
    (board.zoneGroups ?? []).map(({ id, zoneIds }) => {
      const summary = empty(board.regionActivity?.groups[id]);
      for (const zoneId of zoneIds) {
        const zone = zones.get(zoneId);
        if (!zone) continue;
        summary.total += zone.total;
        for (const kind of Object.keys(kindLabels) as CanvasNode['kind'][])
          summary.kinds[kind] += zone.kinds[kind];
        if (zone.updatedAt && zone.updatedAt > (summary.updatedAt ?? ''))
          summary.updatedAt = zone.updatedAt;
      }
      return [id, summary] as const;
    }),
  );
  return { zones, groups };
}

export function RegionDetails({
  summary,
  count = summary.total,
}: {
  summary: RegionSummary;
  count?: number;
}) {
  const distribution = (Object.keys(kindLabels) as CanvasNode['kind'][])
    .filter((kind) => summary.kinds[kind] > 0)
    .map((kind) => `${kindLabels[kind]} ${summary.kinds[kind]}`)
    .join(' · ');
  return (
    <>
      <span>{count} 张卡片</span>
      {distribution && <span>{distribution}</span>}
      <span>
        最近更新{' '}
        {summary.updatedAt ? (
          <time dateTime={summary.updatedAt}>{dateFormat.format(new Date(summary.updatedAt))}</time>
        ) : (
          '暂无记录'
        )}
      </span>
    </>
  );
}

export function RegionIcon({ settings }: { settings?: RegionSettings }) {
  return settings?.icon ? (
    <span className="region-icon" aria-hidden="true">
      {settings.icon}
    </span>
  ) : null;
}

export function RegionTitle({
  region,
  summary,
  locked,
}: {
  region: Zone | ZoneGroup;
  summary: RegionSummary | undefined;
  locked: boolean;
}) {
  return (
    <>
      <span className="region-title">
        <RegionIcon settings={region.settings} />
        {region.title}
        {locked && <span aria-label="已锁定"> 🔒</span>}
      </span>
      {region.settings?.collapsed && summary && <RegionDetails summary={summary} />}
    </>
  );
}

export function RegionControls({
  settings = {},
  inheritedLock,
  busy,
  focus,
  save,
}: {
  settings?: RegionSettings;
  inheritedLock?: boolean;
  busy: boolean;
  focus: () => void;
  save: (settings: RegionSettings, onSaved?: () => void) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [icon, setIcon] = useState('');
  const [description, setDescription] = useState('');
  function toggle(key: 'collapsed' | 'locked') {
    const next = { ...settings };
    if (next[key]) delete next[key];
    else next[key] = true;
    save(next);
  }
  return (
    <>
      <button type="button" disabled={busy} onClick={() => toggle('collapsed')}>
        {settings.collapsed ? '展开' : '折叠'}
      </button>
      <button type="button" disabled={busy || inheritedLock} onClick={() => toggle('locked')}>
        {settings.locked ? '解除持久锁定' : '持久锁定'}
      </button>
      {inheritedLock && <span>由编组锁定</span>}
      <button type="button" disabled={busy} onClick={focus}>
        聚焦
      </button>
      <button
        type="button"
        disabled={busy}
        aria-expanded={editing}
        onClick={() => {
          setIcon(settings.icon ?? '');
          setDescription(settings.description ?? '');
          setEditing(!editing);
        }}
      >
        编辑图标和说明
      </button>
      {!editing && settings.description && (
        <p className="region-description">{settings.description}</p>
      )}
      {editing && (
        <form
          className="region-edit"
          data-desktop-editing
          onSubmit={(event) => {
            event.preventDefault();
            const next = { ...settings };
            if (icon.trim()) next.icon = icon.trim();
            else delete next.icon;
            if (description.trim()) next.description = description.trim();
            else delete next.description;
            save(next, () => setEditing(false));
          }}
        >
          <EmojiPicker value={icon} change={setIcon} />
          <label>
            说明{' '}
            <textarea
              value={description}
              maxLength={500}
              onChange={(event) => setDescription(event.currentTarget.value)}
            />
          </label>
          <button className="note-primary" type="submit" disabled={busy}>
            保存图标和说明
          </button>
        </form>
      )}
    </>
  );
}
