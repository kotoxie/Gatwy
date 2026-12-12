import { useCallback, useEffect, useRef, useState } from 'react';
import type { DriveDirHandle } from '../lib/rdpDrive';

interface RdpDrivePanelProps {
  /** The drive's folder in browser storage, or null while the session has no drive. */
  root: DriveDirHandle | null;
  visible: boolean;
  /** Bumped whenever the host changes the drive, to refresh the listing. */
  changeCount: number;
  /** The host's answer to the drive announcement (null until it answers). */
  accepted: boolean | null;
  onClose: () => void;
}

interface Item {
  name: string;
  dir: boolean;
  size: number;
}

function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

// Names the panel creates must be as acceptable to Windows as those the host creates.
// eslint-disable-next-line no-control-regex
const INVALID_NAME = /[<>:"/\\|?*\u0000-\u001f]|^\.{1,2}$|[. ]$/;

/**
 * Moves files between this computer and the browser drive the remote host sees as "Browser on gatwy".
 * The drive lives in this browser's private storage, so files must be brought in and out here.
 */
export function RdpDrivePanel({ root, visible, changeCount, accepted, onClose }: RdpDrivePanelProps) {
  const [path, setPath] = useState<string[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const uploadRef = useRef<HTMLInputElement>(null);

  const currentDir = useCallback(async (): Promise<DriveDirHandle | null> => {
    if (!root) return null;
    let dir = root;
    for (const part of path) dir = await dir.getDirectoryHandle(part);
    return dir;
  }, [root, path]);

  const refresh = useCallback(async () => {
    try {
      const dir = await currentDir();
      if (!dir) { setItems([]); return; }
      const next: Item[] = [];
      for await (const [name, entry] of dir.entries()) {
        next.push({ name, dir: entry.kind === 'directory', size: entry.kind === 'file' ? (await entry.getFile()).size : 0 });
      }
      next.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      setItems(next);
      setError('');
    } catch {
      setPath([]); // the folder was removed by the host: go back to the top
    }
  }, [currentDir]);

  useEffect(() => { if (visible) void refresh(); }, [visible, refresh, changeCount]);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    try { await task(); setError(''); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    setBusy(false);
    await refresh();
  };

  const upload = (files: FileList | null) => run(async () => {
    const dir = await currentDir();
    if (!dir || !files) return;
    for (const file of Array.from(files)) {
      if (INVALID_NAME.test(file.name)) throw new Error(`"${file.name}" is not a valid Windows file name`);
      const handle = await dir.getFileHandle(file.name, { create: true });
      const w = await handle.createWritable({ keepExistingData: false });
      await w.write({ type: 'write', position: 0, data: new Uint8Array(await file.arrayBuffer()) });
      await w.close();
    }
  });

  const download = (name: string) => run(async () => {
    const dir = await currentDir();
    if (!dir) return;
    // In a real browser getFile() returns a File (a Blob), which can be downloaded as is.
    const file = (await (await dir.getFileHandle(name)).getFile()) as unknown as Blob;
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });

  const remove = (item: Item) => {
    if (!window.confirm(`Delete "${item.name}"${item.dir ? ' and everything in it' : ''} from the browser drive?`)) return;
    void run(async () => {
      const dir = await currentDir();
      if (dir) await dir.removeEntry(item.name, { recursive: item.dir });
    });
  };

  const newFolder = () => {
    const name = window.prompt('New folder name')?.trim();
    if (!name) return;
    if (INVALID_NAME.test(name)) { setError(`"${name}" is not a valid Windows folder name`); return; }
    void run(async () => {
      const dir = await currentDir();
      if (dir) await dir.getDirectoryHandle(name, { create: true });
    });
  };

  if (!visible) return null;

  return (
    <div className="absolute right-2 top-2 z-50 w-80 max-h-[32rem] flex flex-col bg-gray-900 border border-gray-700 rounded-lg shadow-xl text-sm">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-700">
        <span className="font-medium text-white">Browser drive</span>
        <button onClick={onClose} className="text-gray-400 hover:text-white">✕</button>
      </div>

      <p className="px-3 pt-2 text-[11px] text-gray-400 leading-relaxed">
        The remote host sees this as <span className="font-mono text-gray-200">Browser on gatwy</span> in File Explorer.
        It is stored in this browser only: upload files here to use them remotely, and download what the host saves.
      </p>
      {accepted === false && (
        <p className="mx-3 mt-2 px-2 py-1 rounded bg-amber-500/10 text-amber-300 text-[11px]">
          The host refused the drive (drive redirection may be disabled by its policy).
        </p>
      )}

      <div className="flex items-center gap-1 px-3 py-2">
        <button disabled={path.length === 0} onClick={() => setPath((p) => p.slice(0, -1))}
          className="px-2 py-0.5 rounded border border-gray-700 text-gray-300 disabled:opacity-40 hover:bg-gray-800" title="Up one folder">
          ↑
        </button>
        <span className="flex-1 truncate font-mono text-[11px] text-gray-400">\{path.join('\\')}</span>
        <button onClick={newFolder} disabled={busy || !root}
          className="px-2 py-0.5 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 text-[11px] disabled:opacity-40">
          New folder
        </button>
        <button onClick={() => uploadRef.current?.click()} disabled={busy || !root}
          className="px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-[11px] disabled:opacity-40">
          Upload
        </button>
        <input ref={uploadRef} type="file" multiple className="hidden"
          onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
      </div>

      {error && <p className="mx-3 mb-2 text-[11px] text-red-400">{error}</p>}

      <div className="flex-1 overflow-y-auto px-1 pb-2">
        {items.length === 0 ? (
          <p className="px-2 py-4 text-center text-[11px] text-gray-500">{root ? 'This folder is empty.' : 'No drive in this session.'}</p>
        ) : items.map((item) => (
          <div key={item.name} className="group flex items-center gap-2 px-2 py-1 rounded hover:bg-gray-800">
            <span className="w-4 text-center">{item.dir ? '📁' : '📄'}</span>
            {item.dir ? (
              <button onClick={() => setPath((p) => [...p, item.name])} className="flex-1 truncate text-left text-gray-200 hover:underline">
                {item.name}
              </button>
            ) : (
              <span className="flex-1 truncate text-gray-200" title={item.name}>{item.name}</span>
            )}
            {!item.dir && <span className="text-[11px] text-gray-500">{formatSize(item.size)}</span>}
            {!item.dir && (
              <button onClick={() => void download(item.name)} title="Download"
                className="opacity-0 group-hover:opacity-100 text-gray-400 hover:text-white">⬇</button>
            )}
            <button onClick={() => remove(item)} title="Delete"
              className="opacity-0 group-hover:opacity-100 text-gray-400 hover:text-red-400">✕</button>
          </div>
        ))}
      </div>
    </div>
  );
}
