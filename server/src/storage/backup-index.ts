import { effectiveLinkTitle, isManagedFile, linkTitles, type BoardState } from '@atlasdesk/shared';
import type { BackupEntry } from './backup-files.js';
import { fileEntries } from './backup-objects.js';
import { nodeReferences } from './board-manifest.js';

// Private, derived guidance only. Never interpret these labels or paths during restore.
export function recoveryIndex(entries: readonly BackupEntry[], incremental: boolean) {
  const files = new Map(fileEntries(entries).map((entry) => [entry.path, entry.sha256]));
  const lines = [
    'AtlasDesk 私密恢复索引（UTF-8）',
    '请勿分享本目录。只需分享资料时，使用“导出选区”并复查原文、附件及网址。',
    '本索引仅供查找，不参与校验。保留整个仓库，先复制再操作；文件与 SHA-256 以 manifest.json 为准。',
    incremental
      ? '增量点：从上一级 objects 目录复制对应 SHA-256.bin，核对哈希后用原文件名另存。不要直接修改共享对象。'
      : '完整点：从本目录的 data/ 按下列相对路径复制文件。不要直接修改备份。',
    '标签成员见 labeling.tags[].nodeIds。画布结构见 board.json（nodes、zones、zoneGroups、labeling），名称见 title.json。便签是 UTF-8 Markdown，#atlasdesk/画布ID/卡片ID 指向引用目标。',
    '旧版附件可能以 .bin 存储，请用卡片文件名另存；无原图的旧图片仅有处理后的版本。网页正文见 page-copies 中 article.text，截图见 screenshot.data（Base64）。',
    '回收站和便签历史见 recovery/；收件箱见 Inbox/。缺失的原件不能靠恢复点重建，请查其他恢复点。',
    '整库恢复：在 AtlasDesk 程序目录打开 PowerShell，先校验，再恢复到不存在的新目录。不要覆盖活动数据。',
    '替换下列占位符：仓库是恢复点目录的上一级；恢复点 ID 是该目录名。保留路径两侧的引号。',
    '.\\AtlasDesk.Cli.exe --verify-backup <恢复点ID> --backup-root "<仓库>"',
    '.\\AtlasDesk.Cli.exe --restore-backup <恢复点ID> --backup-root "<仓库>" --restore-to "<新目录>"',
  ];
  function locate(path: string) {
    const sha = files.get(path);
    if (sha)
      lines.push(
        '  ' + path + '  SHA-256: ' + sha + (incremental ? '  ../objects/' + sha + '.bin' : ''),
      );
    return Boolean(sha);
  }
  function addBoard(prefix: string, board: BoardState) {
    lines.push('', '画布 ' + board.boardId + '  ' + prefix);
    locate(prefix + '/board.json');
    locate(prefix + '/title.json');
    for (const zone of board.zones)
      lines.push('分区 ' + zone.id + ' ' + JSON.stringify(zone.title));
    for (const tag of board.labeling?.tags ?? [])
      lines.push('标签 ' + JSON.stringify(tag.name) + ' ' + tag.id);
    for (const node of board.nodes) {
      const name = node.kind === 'link' ? effectiveLinkTitle(linkTitles(node)) : node.name;
      lines.push(
        '卡片 ' +
          node.id +
          ' ' +
          node.kind +
          ' ' +
          JSON.stringify(name ?? '') +
          ' 分区 ' +
          (node.zoneId ?? '无'),
      );
      if (node.kind === 'link') {
        locate(prefix + '/page-copies/' + node.id + '.json');
        continue;
      }
      if (node.kind === 'image' && !isManagedFile(node) && node.originalAsset) {
        locate(prefix + '/assets/' + node.originalAsset.id + '.' + node.originalAsset.ext);
        continue;
      }
      const reference = nodeReferences(node)[0];
      if (!reference?.paths.some((path) => locate(prefix + '/' + path)))
        lines.push('  原件缺失，请查其他恢复点。');
    }
  }
  return { addBoard, text: () => lines.join('\r\n') + '\r\n' };
}
