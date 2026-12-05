export interface DroppedFileHandle extends FileSystemFileHandle {
  queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  remove(): Promise<void>;
}

export async function droppedFileHandles(transfer: DataTransfer) {
  // The browser only exposes the native handles during the drop callback.
  const handles = await Promise.all(
    [...transfer.items]
      .filter((item) => item.kind === 'file')
      .map((item) => {
        const source = item as DataTransferItem & {
          getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
        };
        return source.getAsFileSystemHandle?.();
      }),
  );
  if (
    !handles.length ||
    handles.some(
      (handle) =>
        !handle ||
        handle.kind !== 'file' ||
        typeof (handle as DroppedFileHandle).remove !== 'function' ||
        typeof (handle as DroppedFileHandle).requestPermission !== 'function',
    )
  )
    return;
  return handles as DroppedFileHandle[];
}

export async function removeImportedOriginal(handle: DroppedFileHandle, uploaded: File) {
  const current = await handle.getFile();
  if (
    current.name !== uploaded.name ||
    current.size !== uploaded.size ||
    current.lastModified !== uploaded.lastModified
  )
    return false;
  await handle.remove();
  return true;
}
