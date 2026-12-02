import type { DecodedText, TextFormat } from "./text-codec";

export type WorkspaceKind = "fsa" | "opfs" | "memory";

export type FileEntryKind = "file" | "directory";

export type WorkspaceEntry = {
  name: string;
  path: string;
  kind: FileEntryKind;
  size?: number;
  lastModified?: number;
};

export type FileStatInfo = {
  path: string;
  kind: FileEntryKind;
  size: number;
  lastModified: number;
  version: string;
};

export type FileChangeEvent = {
  paths: string[];
  kind: "modified" | "created" | "deleted" | "unknown";
};

export type TextChangeRecord = {
  id: string;
  workspaceId: string;
  path: string;
  beforeText: string | null;
  afterText: string;
  format: TextFormat;
  createdAt: number;
  reverted: boolean;
};

export class WorkspaceConflictError extends Error {
  constructor(
    readonly path: string,
    readonly currentVersion: string,
  ) {
    super(`ファイル「${path}」が外で変更されています。読み直してからやり直してください。`);
    this.name = "WorkspaceConflictError";
  }
}

/**
 * 書き込み先・移動先に同名のファイルまたはフォルダーが既にある。
 * `overwritable` が true のときだけ、利用者の明示的な選択で上書きできる（フォルダーが絡む場合は不可）。
 */
export class WorkspaceExistsError extends Error {
  constructor(
    readonly path: string,
    readonly entryKind: FileEntryKind,
    readonly overwritable: boolean,
  ) {
    super(
      entryKind === "directory"
        ? `「${path}」は既にあるフォルダーです。別の名前を指定してください。`
        : `「${path}」は既にあります。`,
    );
    this.name = "WorkspaceExistsError";
  }
}

/** 名前変更・移動が途中で失敗し、作業フォルダーが中途半端な状態で残った。 */
export class WorkspacePartialMoveError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
    readonly phase: "copy" | "delete",
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      phase === "copy"
        ? `「${from}」を「${to}」へ移す途中で失敗しました。元は残っていますが、移動先に一部がコピーされている可能性があります（${reason}）。`
        : `「${to}」へのコピーは完了しましたが、元の「${from}」を削除できませんでした。両方に残っています（${reason}）。`,
    );
    this.name = "WorkspacePartialMoveError";
  }
}

export class WorkspaceNotFoundError extends Error {
  constructor(readonly path: string) {
    super(`ファイルまたはフォルダーが見つかりません: ${path}`);
    this.name = "WorkspaceNotFoundError";
  }
}

export interface WorkspaceFs {
  readonly id: string;
  readonly name: string;
  readonly kind: WorkspaceKind;

  listDir(relativeDir: string): Promise<WorkspaceEntry[]>;
  stat(relativePath: string): Promise<FileStatInfo>;
  exists(relativePath: string): Promise<boolean>;
  readBytes(relativePath: string): Promise<{ bytes: Uint8Array; stat: FileStatInfo }>;
  /** `exclusive: true` のとき、同名のファイル・フォルダーが既にあれば `WorkspaceExistsError` で拒否する。 */
  writeBytes(
    relativePath: string,
    bytes: Uint8Array,
    options?: { expectedVersion?: string; create?: boolean; exclusive?: boolean },
  ): Promise<FileStatInfo>;
  readText(relativePath: string): Promise<{ decoded: DecodedText; stat: FileStatInfo }>;
  writeText(
    relativePath: string,
    text: string,
    format: TextFormat,
    options?: { expectedVersion?: string; create?: boolean },
  ): Promise<FileStatInfo>;
  mkdir(relativeDir: string): Promise<void>;
  /** 版を指定すると、一致するファイルだけを削除する。 */
  deleteEntry(relativePath: string, options?: { expectedVersion?: string }): Promise<void>;
  /**
   * 移動先が既にあれば `WorkspaceExistsError` で拒否する。
   * `overwrite: true` はファイルからファイルへの上書きだけを許す（フォルダーの混ぜ合わせはしない）。
   */
  renameEntry(fromPath: string, toPath: string, options?: { overwrite?: boolean }): Promise<void>;
  walkFiles(
    relativeDir?: string,
    options?: { maxFiles?: number },
  ): Promise<{ files: WorkspaceEntry[]; truncated: boolean }>;
  subscribeChanges?(listener: (event: FileChangeEvent) => void): () => void;
}
