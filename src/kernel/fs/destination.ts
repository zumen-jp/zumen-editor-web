import { normalizeRelativePath } from "./paths";
import {
  type FileEntryKind,
  type FileStatInfo,
  WorkspaceExistsError,
  type WorkspaceFs,
  WorkspaceNotFoundError,
} from "./types";

type StatSource = Pick<WorkspaceFs, "stat">;

/** 存在しなければ null を返す `stat`。存在しない以外の失敗はそのまま投げる。 */
export async function statIfExists(fs: StatSource, path: string): Promise<FileStatInfo | null> {
  try {
    return await fs.stat(path);
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError) return null;
    throw error;
  }
}

/** 書き込み先に同名のものが既にあれば拒否する（排他書き込みの共通検査）。 */
export async function assertDestinationFree(fs: StatSource, path: string): Promise<void> {
  const existing = await statIfExists(fs, path);
  if (existing) {
    throw new WorkspaceExistsError(existing.path, existing.kind, existing.kind === "file");
  }
}

/**
 * 名前変更・移動の事前検査。黙って上書き・混ぜ合わせをしないための規則をここに集める。
 * - 移動先が既にあれば拒否する。上書きできるのは「ファイル → 既存ファイル」を利用者が選んだ場合だけ。
 * - フォルダーを自分自身の配下へは移せない。
 */
export async function checkRenameDestination(
  fs: StatSource,
  from: string,
  to: string,
  options?: { overwrite?: boolean },
): Promise<{ fromKind: FileEntryKind; replacesFile: boolean }> {
  const fromStat = await fs.stat(from);
  if (fromStat.kind === "directory" && to.startsWith(`${from}/`)) {
    throw new Error(`フォルダー「${from}」を、その中の「${to}」へは移せません。`);
  }
  const toStat = await statIfExists(fs, to);
  if (!toStat) return { fromKind: fromStat.kind, replacesFile: false };

  const overwritable = fromStat.kind === "file" && toStat.kind === "file";
  if (!overwritable || !options?.overwrite) {
    throw new WorkspaceExistsError(to, toStat.kind, overwritable);
  }
  return { fromKind: fromStat.kind, replacesFile: true };
}

/**
 * 同名があるとき、上書きせずに使える別名（`名前-2.拡張子`、`名前-3.拡張子`…）を返す。
 * 元の名前が空いていればそのまま返す。
 */
export async function findAvailablePath(fs: StatSource, rawPath: string): Promise<string> {
  const path = normalizeRelativePath(rawPath);
  if (!(await statIfExists(fs, path))) return path;

  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";

  for (let n = 2; n < 1000; n++) {
    const candidate = `${dir}${stem}-${n}${ext}`;
    if (!(await statIfExists(fs, candidate))) return candidate;
  }
  throw new Error(`「${path}」の別名を決められませんでした。名前を指定してください。`);
}
