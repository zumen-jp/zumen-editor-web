import type { ZumenAssetLoader } from "../drawing/assets";
import type { ZumenEngineFactory } from "../drawing/engine";
import { DrawingDocumentManager } from "../drawing/manager";
import type { ViewCommand, WorkspaceViewState } from "../drawing/types";
import { BackupError, type BackupStore, planFolderBackup } from "../fs/backup";
import { checkRenameDestination, statIfExists } from "../fs/destination";
import { OpfsBackupStore } from "../fs/opfs-fs";
import { extensionOf, isProtectedDrawingOrBimPath } from "../fs/paths";
import { searchWorkspaceText } from "../fs/search";
import {
  type Eol,
  encodeTextBytes,
  sameBytes,
  type TextEncoding,
  type TextFormat,
} from "../fs/text-codec";
import {
  type TextChangeRecord,
  WorkspaceConflictError,
  WorkspaceExistsError,
  type WorkspaceFs,
  WorkspaceNotFoundError,
} from "../fs/types";
import { parseSpreadsheetBytes } from "../sheet/reader";
import { getTextChangeRecord, saveTextChangeRecord } from "../storage/idb";
import { describeActionRequest, validateActionArgs } from "./action-args";
import { guardTextWriteTarget, guardWorkspacePath } from "./guard";
import {
  ACTION_LABELS,
  type ActionConflict,
  type ActionDetail,
  type ActionKind,
  type ActionProposal,
  type ActionRequest,
  type Actor,
  OperationError,
} from "./types";

export interface ViewBridge {
  getViewState(): WorkspaceViewState;
  dispatchViewCommand(command: ViewCommand): void;
  isTextDirty(path: string): boolean;
  notifyFileChanged(path: string, kind?: "deleted"): void;
}

const DEFAULT_VIEW_BRIDGE: ViewBridge = {
  getViewState: () => ({ activePath: null, openTabs: [] }),
  dispatchViewCommand: () => undefined,
  isTextDirty: () => false,
  notifyFileChanged: () => undefined,
};

/**
 * ブラウザ内で動作する zumen-editor-web の中核カーネル。
 * UI 操作とエージェントツールの双方がこのインスタンスを経由し、同じ文書・同じ権限規則を共有する。
 */
export class BrowserKernel {
  readonly fs: WorkspaceFs;
  readonly drawings: DrawingDocumentManager;
  readonly backups: BackupStore;
  private viewBridge: ViewBridge;
  private readonly actions = new Map<string, ActionProposal>();
  /** 札ごとに、利用者が札の上で受け入れた判断（上書き・控えなし）。札の外からは変えられない。 */
  private readonly acceptedConflicts = new Map<string, Set<ActionConflict>>();
  private readonly textChanges = new Map<string, TextChangeRecord>();
  private readonly actionListeners = new Set<() => void>();

  constructor(params: {
    fs: WorkspaceFs;
    engineFactory: ZumenEngineFactory;
    assets: ZumenAssetLoader;
    viewBridge?: ViewBridge;
    /** 控えの保存先。省略時は OPFS。単体テストではメモリ内のものを渡す。 */
    backups?: BackupStore;
  }) {
    this.fs = params.fs;
    this.backups = params.backups ?? new OpfsBackupStore();
    this.drawings = new DrawingDocumentManager(
      params.fs,
      params.engineFactory,
      params.assets,
      this.backups,
    );
    this.viewBridge = params.viewBridge ?? DEFAULT_VIEW_BRIDGE;
  }

  setViewBridge(bridge: ViewBridge): void {
    this.viewBridge = bridge;
  }

  getViewState(): WorkspaceViewState {
    return this.viewBridge.getViewState();
  }

  dispatchViewCommand(command: ViewCommand): void {
    this.viewBridge.dispatchViewCommand(command);
  }

  subscribeActions(listener: () => void): () => void {
    this.actionListeners.add(listener);
    return () => this.actionListeners.delete(listener);
  }

  private emitActions(): void {
    for (const fn of this.actionListeners) fn();
  }

  listActions(): ActionProposal[] {
    return [...this.actions.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  getAction(id: string): ActionProposal | undefined {
    return this.actions.get(id);
  }

  /**
   * エージェント用: 境界操作（commit 分類）の確認の札を発行する。実行は行わない。
   * 引数は種別ごとに検証・正規化し、札に表示する明細と実行に使う値を同じものにする。
   */
  async proposeAction(params: {
    kind: ActionKind;
    summary: string;
    args: unknown;
  }): Promise<ActionProposal> {
    const request = validateActionArgs(params.kind, params.args);
    const details = describeActionRequest(request);
    // 作成先・書き出し先・移動先に同名があるときは、札を出す時点で上書きになることを示す。
    // 実行時にも改めて確かめる（札を出してから実行までの間に状況が変わりうるため）。
    const occupied = await this.probeDestination(request);
    if (occupied) {
      details.push({
        label: "注意",
        value: occupied.overwritable
          ? `「${occupied.path}」は既にあります。実行すると上書きの確認に進みます。`
          : `「${occupied.path}」は既にあり、上書きできません。別の名前が必要です。`,
        tone: "warn",
      });
    }
    details.push(...(await this.describeDeleteTarget(request)));
    const proposal: ActionProposal = {
      ...request,
      id: crypto.randomUUID(),
      title: ACTION_LABELS[request.kind],
      summary: params.summary,
      details,
      status: "pending",
      createdAt: Date.now(),
    };
    this.actions.set(proposal.id, proposal);
    this.emitActions();
    return proposal;
  }

  /** 作成先・書き出し先・移動先が既にふさがっているかを調べる（ふさがっていなければ null）。 */
  private async probeDestination(request: ActionRequest): Promise<WorkspaceExistsError | null> {
    switch (request.kind) {
      case "create_drawing":
      case "export_drawing": {
        const dest =
          request.kind === "create_drawing" ? request.params.path : request.params.targetPath;
        const existing = await statIfExists(this.fs, dest);
        return existing
          ? new WorkspaceExistsError(dest, existing.kind, existing.kind === "file")
          : null;
      }
      case "rename_entry":
        try {
          await checkRenameDestination(this.fs, request.params.path, request.params.to);
          return null;
        } catch (error) {
          // 移動元が無いなどの問題は実行時に報告する。ここでは「既にある」だけを拾う。
          return error instanceof WorkspaceExistsError ? error : null;
        }
      default:
        return null;
    }
  }

  /** フォルダーの削除では、消える中身の量と、控えを取れるかどうかを札に示す。 */
  private async describeDeleteTarget(request: ActionRequest): Promise<ActionDetail[]> {
    if (request.kind !== "delete_entry") return [];
    const existing = await statIfExists(this.fs, request.params.path);
    if (existing?.kind !== "directory") return [];
    const plan = await planFolderBackup(this.fs, request.params.path);
    if (plan.overLimit) {
      return [
        {
          label: "注意",
          value: `フォルダーです。${plan.overLimit}。実行すると、控えなしで削除するかの確認に進みます。`,
          tone: "warn",
        },
      ];
    }
    return [
      {
        label: "中身",
        value: `フォルダー（配下のファイル ${plan.files.length} 件・合計 ${plan.totalBytes.toLocaleString()} B）。すべて控えてから削除します。`,
      },
    ];
  }

  /** 削除の前に控えを取る。フォルダーは配下のファイルをすべて控える。戻り値は控えた件数。 */
  private async backupBeforeDelete(target: string, kind: "file" | "directory"): Promise<number> {
    if (kind === "file") {
      const { bytes } = await this.fs.readBytes(target);
      await this.backups.saveBackup(this.fs.id, target, bytes);
      return 1;
    }
    const plan = await planFolderBackup(this.fs, target);
    if (plan.overLimit) throw new BackupError(plan.overLimit);
    for (const file of plan.files) {
      const { bytes } = await this.fs.readBytes(file.path);
      await this.backups.saveBackup(this.fs.id, file.path, bytes);
    }
    return plan.files.length;
  }

  /**
   * 人間専用: 確認の札を実行する。
   * `force` は「札に今示されている問題（上書きになる・控えを取れない）を受け入れて進める」という
   * 利用者の選択で、問題が札に示された後にだけ受け付ける。受け入れた判断は札ごとに覚えておく。
   */
  async executeAction(
    actor: Actor,
    id: string,
    options?: { force?: boolean },
  ): Promise<ActionProposal> {
    if (actor !== "human") {
      throw new OperationError("forbidden", "確認の札を実行できるのは利用者だけです。");
    }
    const action = this.actions.get(id);
    if (!action) throw new OperationError("not_found", "確認の札が見つかりません。");
    if (action.status !== "pending") {
      throw new OperationError("conflict", "この確認の札はすでに処理済みです。");
    }
    const force = options?.force === true;
    if (force && !action.conflict) {
      throw new OperationError(
        "bad_request",
        "上書きや控えなしの実行は、その問題が示された確認の札でだけ選べます。",
      );
    }
    const accepted = this.acceptedConflicts.get(id) ?? new Set<ActionConflict>();
    if (force && action.conflict) {
      accepted.add(action.conflict);
      this.acceptedConflicts.set(id, accepted);
    }
    const overwrite = accepted.has("destination_exists");
    const discardOutside = accepted.has("changed_outside");
    const skipBackup = accepted.has("backup_failed");
    const backupNote = skipBackup ? "控えは残していません" : "直前の内容を OPFS に控え保存";

    try {
      let resultMessage = "実行しました。";
      switch (action.kind) {
        case "create_drawing": {
          const { path: target, unit } = action.params;
          await this.drawings.createNewDxf(target, unit, { overwrite, skipBackup });
          this.viewBridge.notifyFileChanged(target);
          this.viewBridge.dispatchViewCommand({ type: "open", path: target });
          resultMessage = overwrite
            ? `既存の「${target}」を新規 DXF で置き換えました（${backupNote}）。`
            : `新規 DXF「${target}」を作成しました。`;
          break;
        }
        case "save_drawing": {
          const target = action.params.path;
          await this.drawings.save(target, { force: discardOutside, skipBackup });
          this.viewBridge.notifyFileChanged(target);
          resultMessage = discardOutside
            ? `外での変更を破棄して、図面「${target}」を上書き保存しました（${backupNote}）。`
            : `図面「${target}」を上書き保存しました（${backupNote}）。`;
          break;
        }
        case "export_drawing": {
          const { path: source, targetPath: target, format } = action.params;
          const out = await this.drawings.exportDrawing(source, target, format, {
            overwrite,
            skipBackup,
          });
          this.viewBridge.notifyFileChanged(out.targetPath);
          resultMessage = overwrite
            ? `既存の「${out.targetPath}」を書き出し（${out.bytes.toLocaleString()} B）で置き換えました（${backupNote}）。`
            : `「${out.targetPath}」（${out.bytes.toLocaleString()} B）へ書き出しました。`;
          break;
        }
        case "create_folder": {
          const dir = action.params.path;
          await this.fs.mkdir(dir);
          this.viewBridge.notifyFileChanged(dir);
          resultMessage = `フォルダー「${dir}」を作成しました。`;
          break;
        }
        case "rename_entry": {
          const { path: from, to } = action.params;
          if (overwrite && !skipBackup) {
            const existing = await statIfExists(this.fs, to);
            if (existing?.kind === "file") {
              const { bytes } = await this.fs.readBytes(to);
              await this.backups.saveBackup(this.fs.id, to, bytes);
            }
          }
          await this.fs.renameEntry(from, to, { overwrite });
          this.viewBridge.notifyFileChanged(to);
          resultMessage = overwrite
            ? `既存の「${to}」を「${from}」で置き換えました（${backupNote}）。`
            : `「${from}」を「${to}」へ変更しました。`;
          break;
        }
        case "delete_entry": {
          const target = action.params.path;
          const stat = await this.fs.stat(target);
          // 控えをすべて取り終えてから削除する。途中で失敗したら何も消さない。
          const backedUp = skipBackup ? 0 : await this.backupBeforeDelete(target, stat.kind);
          await this.fs.deleteEntry(target);
          this.viewBridge.notifyFileChanged(target);
          if (stat.kind === "file") {
            resultMessage = `「${target}」を削除しました（${backupNote}）。`;
          } else if (skipBackup) {
            resultMessage = `フォルダー「${target}」を中身ごと削除しました（控えは残していません）。`;
          } else {
            resultMessage = `フォルダー「${target}」を削除しました（配下のファイル ${backedUp} 件を OPFS に控え保存）。`;
          }
          break;
        }
        case "convert_encoding": {
          const { path: target, encoding, eol, bom } = action.params;
          const { decoded, stat } = await this.fs.readText(target);
          const format: TextFormat = {
            encoding: encoding ?? decoded.encoding,
            eol: eol ?? decoded.eol,
            bom: bom ?? decoded.bom,
          };
          await this.fs.writeText(target, decoded.text, format, {
            expectedVersion: stat.version,
          });
          this.viewBridge.notifyFileChanged(target);
          resultMessage = `「${target}」を ${format.encoding} / ${format.eol.toUpperCase()} へ変換して保存しました。`;
          break;
        }
      }
      action.status = "executed";
      action.resultMessage = resultMessage;
      delete action.conflict;
      delete action.errorMessage;
      this.acceptedConflicts.delete(id);
      this.emitActions();
      return action;
    } catch (error) {
      if (error instanceof BackupError) {
        // 控えを取れない。黙って続けず、札の上で利用者に選ばせる（上書き・削除はまだ行っていない）。
        const message = `${error.message}上書き・削除はまだ行っていません。控えなしで続けると、今の内容は元に戻せません。`;
        action.conflict = "backup_failed";
        action.errorMessage = message;
        this.emitActions();
        throw new OperationError("conflict", message);
      }
      if (action.kind === "save_drawing" && error instanceof WorkspaceConflictError) {
        // 競合は失敗として閉じず、札の上で利用者に選ばせる（黙って上書きも、黙って諦めもしない）。
        const message = `「${action.params.path}」は開いた後に外で変更されています。上書きすると、外で行われた変更は失われます。`;
        action.conflict = "changed_outside";
        action.errorMessage = message;
        this.emitActions();
        throw new OperationError("conflict", message);
      }
      if (error instanceof WorkspaceExistsError && error.overwritable) {
        // 同名のファイルがある。黙って上書きせず、札の上で利用者に選ばせる。
        const message = `「${error.path}」は既にあります。上書きすると現在の内容は置き換わります（直前の内容は OPFS に控えます）。`;
        action.conflict = "destination_exists";
        action.errorMessage = message;
        this.emitActions();
        throw new OperationError("conflict", message);
      }
      action.status = "failed";
      action.errorMessage = error instanceof Error ? error.message : String(error);
      delete action.conflict;
      this.acceptedConflicts.delete(id);
      this.emitActions();
      throw error;
    }
  }

  /** 人間専用: 確認の札を却下する。 */
  dismissAction(actor: Actor, id: string): ActionProposal {
    if (actor !== "human") {
      throw new OperationError("forbidden", "確認の札を退けられるのは利用者だけです。");
    }
    const action = this.actions.get(id);
    if (!action) throw new OperationError("not_found", "確認の札が見つかりません。");
    if (action.status === "pending") {
      action.status = "dismissed";
      this.acceptedConflicts.delete(id);
      this.emitActions();
    }
    return action;
  }

  /** テキストの書き込み（エージェントの場合は差分記録を残し、図面・未保存タブを保護する）。 */
  async writeTextSafe(
    actor: Actor,
    params: {
      path: string;
      text: string;
      encoding?: TextEncoding;
      eol?: Eol;
      bom?: boolean;
      expectedVersion?: string;
    },
  ): Promise<{ path: string; version: string; format: TextFormat; change?: TextChangeRecord }> {
    const path = guardTextWriteTarget(params.path);
    if (actor === "agent" && this.viewBridge.isTextDirty(path)) {
      throw new OperationError(
        "conflict",
        `「${path}」はエディターで未保存の編集中のため上書きできません。利用者に保存または破棄を依頼してください。`,
      );
    }

    let beforeText: string | null = null;
    let format: TextFormat = {
      encoding: params.encoding ?? "utf-8",
      eol: params.eol ?? "lf",
      bom: params.bom ?? false,
    };
    let expectedVersion = params.expectedVersion;

    if (await this.fs.exists(path)) {
      const existing = await this.fs.readText(path);
      beforeText = existing.decoded.text;
      // 既存ファイルでは元の文字コード・改行・BOM を勝手に変えない（明示変換は action_propose）
      format = {
        encoding: existing.decoded.encoding,
        eol: existing.decoded.eol,
        bom: existing.decoded.bom,
      };
      expectedVersion ??= existing.stat.version;
    }

    const stat = await this.fs.writeText(path, params.text, format, {
      expectedVersion,
      create: true,
    });
    this.viewBridge.notifyFileChanged(path);

    let change: TextChangeRecord | undefined;
    if (actor === "agent") {
      change = {
        id: crypto.randomUUID(),
        workspaceId: this.fs.id,
        path,
        beforeText,
        afterText: params.text,
        format,
        createdAt: Date.now(),
        reverted: false,
      };
      this.textChanges.set(change.id, change);
      await saveTextChangeRecord(change);
    }
    return { path, version: stat.version, format, ...(change ? { change } : {}) };
  }

  /** テキストの部分置換（エージェント向け）。 */
  async editTextSafe(
    actor: Actor,
    params: { path: string; oldText: string; newText: string; replaceAll?: boolean },
  ) {
    const path = guardTextWriteTarget(params.path);
    const { decoded, stat } = await this.fs.readText(path);
    if (!params.oldText) {
      throw new OperationError("bad_request", "oldText を指定してください。");
    }
    const occurrences = decoded.text.split(params.oldText).length - 1;
    if (occurrences === 0) {
      throw new OperationError("not_found", "置換対象の文字列が見つかりませんでした。");
    }
    if (occurrences > 1 && !params.replaceAll) {
      throw new OperationError(
        "conflict",
        `置換対象が ${occurrences} か所あります。周囲の行を含めて一意にするか replaceAll: true を指定してください。`,
      );
    }
    const nextText = params.replaceAll
      ? decoded.text.replaceAll(params.oldText, params.newText)
      : decoded.text.replace(params.oldText, params.newText);
    return this.writeTextSafe(actor, {
      path,
      text: nextText,
      expectedVersion: stat.version,
    });
  }

  /** 人間専用: エージェントが書き換えたテキストを元に戻す。 */
  async revertTextChange(actor: Actor, changeId: string): Promise<TextChangeRecord> {
    if (actor !== "human") {
      throw new OperationError("forbidden", "テキスト変更の復元は利用者だけが行えます。");
    }
    const record = this.textChanges.get(changeId) ?? (await getTextChangeRecord(changeId));
    if (!record || record.workspaceId !== this.fs.id) {
      throw new OperationError("not_found", "この作業フォルダーに変更記録が見つかりません。");
    }
    if (record.reverted) return record;

    const { path, beforeText } = record;
    const assertTabSaved = () => {
      if (this.viewBridge.isTextDirty(path)) {
        throw new OperationError(
          "conflict",
          `「${path}」には未保存の編集があるため、元に戻せません。`,
        );
      }
    };
    assertTabSaved();
    const expected = encodeTextBytes(record.afterText, record.format);
    const changed = new OperationError(
      "conflict",
      `「${path}」はテキスト更新時と状態が異なるため、元に戻せません。`,
    );
    try {
      const target = await this.fs.stat(path);
      if (target.kind !== "file" || target.size !== expected.byteLength) throw changed;
      const { bytes, stat } = await this.fs.readBytes(path);
      if (!sameBytes(bytes, expected)) throw changed;

      if (beforeText === null) {
        // 照合したバイト列をそのまま控え、控えの保存中に始まった編集も保護する。
        await this.backups.saveBackup(this.fs.id, path, bytes);
        assertTabSaved();
        await this.fs.deleteEntry(path, { expectedVersion: stat.version });
      } else {
        assertTabSaved();
        await this.fs.writeText(path, beforeText, record.format, {
          expectedVersion: stat.version,
          create: false,
        });
      }
    } catch (error) {
      if (
        error instanceof WorkspaceNotFoundError ||
        error instanceof WorkspaceConflictError ||
        (error instanceof DOMException && error.name === "TypeMismatchError")
      ) {
        throw changed;
      }
      throw error;
    }
    record.reverted = true;
    this.textChanges.set(record.id, record);
    await saveTextChangeRecord(record);
    this.viewBridge.notifyFileChanged(path, beforeText === null ? "deleted" : undefined);
    return record;
  }

  async readSpreadsheet(rawPath: string) {
    const path = guardWorkspacePath(rawPath);
    if (isProtectedDrawingOrBimPath(path)) {
      throw new OperationError("bad_request", "図面ファイルは drawing_open で開いてください。");
    }
    const { bytes, stat } = await this.fs.readBytes(path);
    const parsed = await parseSpreadsheetBytes(bytes, extensionOf(path));
    return { path, version: stat.version, ...parsed };
  }

  async searchText(
    query: string,
    options?: { path?: string; caseSensitive?: boolean; regex?: boolean; limit?: number },
  ) {
    const base = options?.path ? guardWorkspacePath(options.path, { allowEmpty: true }) : "";
    return searchWorkspaceText(this.fs, query, { ...options, path: base });
  }

  async dispose(): Promise<void> {
    await this.drawings.closeAll();
  }
}
