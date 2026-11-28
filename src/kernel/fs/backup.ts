import { normalizeRelativePath } from "./paths";
import type { WorkspaceEntry, WorkspaceFs } from "./types";

export type BackupEntryInfo = {
  id: string;
  createdAt: number;
  size: number;
};

/**
 * 控えを保存できなかった。握りつぶさず呼び出し元へ伝え、上書き・削除を止める。
 * `reason` は句点なしの短い理由（例: 「空き容量が足りません」）。
 */
export class BackupError extends Error {
  constructor(readonly reason: string) {
    super(`控えを保存できませんでした: ${reason}。`);
    this.name = "BackupError";
  }
}

/** 上書き・削除の直前の内容を残す控えの保存先。保存できなければ `BackupError` を投げる。 */
export interface BackupStore {
  saveBackup(
    workspaceId: string,
    relativePath: string,
    bytes: Uint8Array,
  ): Promise<BackupEntryInfo>;
  listBackups(workspaceId: string, relativePath: string): Promise<BackupEntryInfo[]>;
  readBackup(
    workspaceId: string,
    relativePath: string,
    backupId: string,
  ): Promise<Uint8Array | null>;
}

/** フォルダー削除の前に控えを取る上限。超える場合は控えを取りきれないことを利用者に示す。 */
export const MAX_FOLDER_BACKUP_FILES = 500;
export const MAX_FOLDER_BACKUP_BYTES = 200 * 1024 * 1024;

export type FolderBackupPlan = {
  files: WorkspaceEntry[];
  totalBytes: number;
  /** 上限を超えて控えを取りきれない理由（句点なし）。取りきれるなら null。 */
  overLimit: string | null;
};

/**
 * フォルダー配下のファイルを、控えの対象として漏れなく数える。
 * 検索用の `walkFiles` は `.git` などを読み飛ばすため、削除前の控えには使わない。
 */
export async function planFolderBackup(fs: WorkspaceFs, rawDir: string): Promise<FolderBackupPlan> {
  const files: WorkspaceEntry[] = [];
  let totalBytes = 0;
  const queue = [normalizeRelativePath(rawDir)];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const entry of await fs.listDir(current)) {
      if (entry.kind === "directory") {
        queue.push(entry.path);
        continue;
      }
      if (files.length >= MAX_FOLDER_BACKUP_FILES) {
        return {
          files,
          totalBytes,
          overLimit: `配下のファイルが ${MAX_FOLDER_BACKUP_FILES} 件を超えるため、控えを取りきれません`,
        };
      }
      files.push(entry);
      totalBytes += entry.size ?? 0;
      if (totalBytes > MAX_FOLDER_BACKUP_BYTES) {
        return {
          files,
          totalBytes,
          overLimit: `配下のファイルの合計が ${Math.floor(MAX_FOLDER_BACKUP_BYTES / (1024 * 1024))} MB を超えるため、控えを取りきれません`,
        };
      }
    }
  }
  return { files, totalBytes, overLimit: null };
}

/**
 * 単体テストや非ブラウザ検証で使うメモリ内の控えストア。
 * `failWith` に理由を入れると、以後の保存を失敗させる（容量不足などの再現用）。
 */
export class MemoryBackupStore implements BackupStore {
  failWith: string | null = null;
  private readonly entries = new Map<string, { info: BackupEntryInfo; bytes: Uint8Array }[]>();
  private serial = 0;

  private keyOf(workspaceId: string, relativePath: string): string {
    return `${workspaceId}\n${normalizeRelativePath(relativePath)}`;
  }

  async saveBackup(
    workspaceId: string,
    relativePath: string,
    bytes: Uint8Array,
  ): Promise<BackupEntryInfo> {
    if (this.failWith) throw new BackupError(this.failWith);
    const createdAt = ++this.serial;
    const info = { id: `memory-${createdAt}`, createdAt, size: bytes.byteLength };
    const key = this.keyOf(workspaceId, relativePath);
    const list = this.entries.get(key) ?? [];
    list.unshift({ info, bytes: new Uint8Array(bytes) });
    this.entries.set(key, list);
    return info;
  }

  async listBackups(workspaceId: string, relativePath: string): Promise<BackupEntryInfo[]> {
    return (this.entries.get(this.keyOf(workspaceId, relativePath)) ?? []).map((e) => e.info);
  }

  async readBackup(
    workspaceId: string,
    relativePath: string,
    backupId: string,
  ): Promise<Uint8Array | null> {
    const found = (this.entries.get(this.keyOf(workspaceId, relativePath)) ?? []).find(
      (e) => e.info.id === backupId,
    );
    return found ? new Uint8Array(found.bytes) : null;
  }
}
