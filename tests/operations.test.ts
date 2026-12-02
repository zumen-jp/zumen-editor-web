import assert from "node:assert/strict";
import test from "node:test";
import type { AgentInputItem } from "@openai/agents";
import { pruneOldImagesFromInputItems } from "../src/kernel/agent/compaction";
import { AGENT_TOOL_NAMES } from "../src/kernel/agent/tools";
import { MAX_FOLDER_BACKUP_FILES, MemoryBackupStore } from "../src/kernel/fs/backup";
import { MemoryWorkspaceFs } from "../src/kernel/fs/opfs-fs";
import { describeActionRequest, validateActionArgs } from "../src/kernel/operations/action-args";
import { guardTextWriteTarget, guardWorkspacePath } from "../src/kernel/operations/guard";
import { BrowserKernel } from "../src/kernel/operations/kernel";
import { checkOperationSymmetry } from "../src/kernel/operations/ledger";
import { ACTION_KINDS, type ActionKind, OperationError } from "../src/kernel/operations/types";

test("操作台帳（OPERATIONS）がツール一覧・確認の札と完全に整合し commit 漏洩がない", () => {
  const problems = checkOperationSymmetry({
    agentTools: AGENT_TOOL_NAMES,
    actionKinds: ACTION_KINDS,
  });
  assert.deepEqual(problems, []);
});

test("パスガードが作業フォルダー外・絶対パス・予約名を拒否する", () => {
  assert.equal(guardWorkspacePath("drawings/plan.dxf"), "drawings/plan.dxf");
  assert.equal(guardWorkspacePath("./notes\\memo.txt"), "notes/memo.txt");

  for (const bad of [
    "../secret.txt",
    "a/../../outside.dxf",
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "bad\0name.txt",
    "CON.txt",
  ]) {
    assert.throws(() => guardWorkspacePath(bad), `拒否すべきパスが通りました: ${bad}`);
  }
});

test("テキスト書き換えガードが図面・IFC への直接書き込みを拒否する", () => {
  assert.equal(guardTextWriteTarget("notes/spec.md"), "notes/spec.md");
  for (const protectedFile of [
    "plan.dxf",
    "detail.dwg",
    "house.jww",
    "bridge.sfc",
    "road.p21",
    "model.ifc",
    "archive.ifczip",
  ]) {
    assert.throws(
      () => guardTextWriteTarget(protectedFile),
      `保護対象がテキスト書込で通りました: ${protectedFile}`,
    );
  }
});

test("確認の札の引数を種別ごとに検証・正規化し、表示用の明細を実引数から組み立てる", () => {
  const exported = validateActionArgs("export_drawing", {
    path: ".\\drawings\\plan.dxf",
    targetPath: "out/plan.png",
    format: "png",
  });
  assert.deepEqual(exported, {
    kind: "export_drawing",
    params: { path: "drawings/plan.dxf", targetPath: "out/plan.png", format: "png" },
  });
  assert.deepEqual(describeActionRequest(exported), [
    { label: "元の図面", value: "drawings/plan.dxf" },
    { label: "書き出し先", value: "out/plan.png" },
    { label: "形式", value: "PNG" },
  ]);

  // 省略値も札に出る値として確定させる
  const created = validateActionArgs("create_drawing", { path: "new/plan.dxf" });
  assert.deepEqual(created.params, { path: "new/plan.dxf", unit: "millimeter" });
  assert.deepEqual(describeActionRequest(created), [
    { label: "作成先", value: "new/plan.dxf" },
    { label: "単位", value: "ミリメートル" },
  ]);

  const converted = validateActionArgs("convert_encoding", {
    path: "notes/memo.txt",
    encoding: "shift_jis",
  });
  assert.deepEqual(describeActionRequest(converted), [
    { label: "対象", value: "notes/memo.txt" },
    { label: "文字コード", value: "Shift_JIS" },
    { label: "改行", value: "変更しない" },
    { label: "BOM", value: "変更しない" },
  ]);

  assert.deepEqual(
    describeActionRequest(validateActionArgs("rename_entry", { path: "a.txt", to: "b/a.txt" })),
    [
      { label: "変更前", value: "a.txt" },
      { label: "変更後", value: "b/a.txt" },
    ],
  );
});

test("確認の札は force・未知のキー・不正な値を札を出す前に拒否する", () => {
  const rejected: Array<[ActionKind, unknown, RegExp]> = [
    // 競合を無視する上書きはエージェントから指定できない
    ["save_drawing", { path: "plan.dxf", force: true }, /force は指定できません/],
    ["delete_entry", { path: "plan.dxf", recursive: true }, /未対応の引数です: recursive/],
    ["save_drawing", {}, /path/],
    ["save_drawing", { path: "notes/memo.txt" }, /図面ファイルではありません/],
    ["delete_entry", { path: "../outside.dxf" }, /作業フォルダーの外/],
    ["rename_entry", { path: "a.txt", to: "C:\\Windows\\a.txt" }, /作業フォルダーの外/],
    ["rename_entry", { path: "a.txt", to: "./a.txt" }, /同じ/],
    ["create_drawing", { path: "new/plan.dwg" }, /\.dxf/],
    ["create_drawing", { path: "new/plan.dxf", unit: "inch" }, /unit/],
    ["export_drawing", { path: "plan.dxf", targetPath: "plan.dxf", format: "png" }, /拡張子/],
    ["export_drawing", { path: "plan.dxf", targetPath: "plan.dxf", format: "dxf" }, /同じパス/],
    ["export_drawing", { path: "plan.dxf", targetPath: "plan.svg" }, /format/],
    ["convert_encoding", { path: "notes/memo.txt" }, /1 つ以上/],
    [
      "convert_encoding",
      { path: "plan.dxf", encoding: "utf-8" },
      /テキストツールで直接書き換えられません/,
    ],
    ["convert_encoding", { path: "notes/memo.txt", encoding: "euc-jp" }, /encoding/],
    ["create_folder", "drawings", /引数が正しくありません/],
  ];
  for (const [kind, args, pattern] of rejected) {
    assert.throws(
      () => validateActionArgs(kind, args),
      (error: unknown) => error instanceof OperationError && pattern.test(error.message),
      `拒否すべき引数が通りました: ${kind} ${JSON.stringify(args)}`,
    );
  }
});

/** 図面エンジンを使わない（ファイル操作だけの）カーネルを作る。 */
function createFileOnlyKernel(memFs: MemoryWorkspaceFs, backups: MemoryBackupStore): BrowserKernel {
  const unused = () => Promise.reject(new Error("このテストでは図面エンジンを使わない"));
  return new BrowserKernel({
    fs: memFs,
    engineFactory: { createSession: unused },
    assets: { loadCatalogBytes: unused, listProfiles: unused },
    backups,
  });
}

async function readLatestBackup(
  backups: MemoryBackupStore,
  memFs: MemoryWorkspaceFs,
  path: string,
): Promise<string | null> {
  const [latest] = await backups.listBackups(memFs.id, path);
  if (!latest) return null;
  const bytes = await backups.readBackup(memFs.id, path, latest.id);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

test("テキストの復元は、AI の変更後に利用者が保存した追記を残す", async () => {
  const memFs = new MemoryWorkspaceFs({ "既存.txt": "変更前" });
  const kernel = createFileOnlyKernel(memFs, new MemoryBackupStore());
  for (const path of ["既存.txt", "新規.txt"]) {
    const { change } = await kernel.writeTextSafe("agent", { path, text: "AI の変更" });
    assert.ok(change);
    const edited = "AI の変更\n利用者の追記";
    await kernel.writeTextSafe("human", { path, text: edited });
    await assert.rejects(
      () => kernel.revertTextChange("human", change.id),
      (err: unknown) => err instanceof OperationError && err.code === "conflict",
    );
    assert.equal((await memFs.readText(path)).decoded.text, edited);
    assert.equal(change.reverted, false);
  }
});

test("テキストの復元は、未保存の編集と本文が同じでも形式が変わったファイルを保護する", async () => {
  const path = "メモ.txt";
  const memFs = new MemoryWorkspaceFs({ [path]: "変更前" });
  const kernel = createFileOnlyKernel(memFs, new MemoryBackupStore());
  const { change } = await kernel.writeTextSafe("agent", { path, text: "AI の変更\n" });
  assert.ok(change);
  let dirty = true;
  kernel.setViewBridge({
    getViewState: () => ({ activePath: path, openTabs: [] }),
    dispatchViewCommand: () => {},
    isTextDirty: (target) => dirty && target === path,
    notifyFileChanged: () => assert.fail("編集中のファイルを再読込してはいけない"),
  });
  const isConflict = (err: unknown) => err instanceof OperationError && err.code === "conflict";
  await assert.rejects(() => kernel.revertTextChange("human", change.id), isConflict);
  assert.equal((await memFs.readText(path)).decoded.text, change.afterText);
  dirty = false;
  const reformatted = new TextEncoder().encode("\uFEFFAI の変更\r\n");
  await memFs.writeBytes(path, reformatted);
  await assert.rejects(() => kernel.revertTextChange("human", change.id), isConflict);
  assert.deepEqual((await memFs.readBytes(path)).bytes, reformatted);
  assert.equal(change.reverted, false);
});

test("既存テキストは変更前の形式で復元し、同じ長さの別の内容は上書きしない", async () => {
  const path = "既存.txt";
  const original = new TextEncoder().encode("\uFEFF変更前\r\n");
  const memFs = new MemoryWorkspaceFs({ [path]: original });
  const kernel = createFileOnlyKernel(memFs, new MemoryBackupStore());
  const first = await kernel.writeTextSafe("agent", { path, text: "北側\n" });
  assert.ok(first.change);
  assert.equal((await kernel.revertTextChange("human", first.change.id)).reverted, true);
  assert.deepEqual((await memFs.readBytes(path)).bytes, original);

  const { change } = await kernel.writeTextSafe("agent", { path, text: "北側\n" });
  assert.ok(change);
  await kernel.writeTextSafe("human", { path, text: "南側\n" });
  await assert.rejects(
    () => kernel.revertTextChange("human", change.id),
    (err: unknown) => err instanceof OperationError && err.code === "conflict",
  );
  assert.equal((await memFs.readText(path)).decoded.text, "南側\n");
  assert.equal(change.reverted, false);
});

test("テキスト復元は削除済みのファイルを再作成せず、同名のフォルダーも保護する", async () => {
  const memFs = new MemoryWorkspaceFs({ "削除済み.txt": "変更前" });
  const kernel = createFileOnlyKernel(memFs, new MemoryBackupStore());
  const removed = await kernel.writeTextSafe("agent", { path: "削除済み.txt", text: "変更後" });
  const replaced = await kernel.writeTextSafe("agent", { path: "同名.txt", text: "新規" });
  assert.ok(removed.change && replaced.change);
  await memFs.deleteEntry(removed.path);
  await memFs.deleteEntry(replaced.path);
  await memFs.writeBytes("同名.txt/残す.txt", new TextEncoder().encode("残す"));

  for (const change of [removed.change, replaced.change]) {
    await assert.rejects(
      () => kernel.revertTextChange("human", change.id),
      (err: unknown) => err instanceof OperationError && err.code === "conflict",
    );
    assert.equal(change.reverted, false);
  }
  assert.equal(await memFs.exists(removed.path), false);
  assert.equal((await memFs.readText("同名.txt/残す.txt")).decoded.text, "残す");
});

test("既存テキストの復元は、照合後から書き戻しまでの間の外部更新を残す", async (t) => {
  const path = "既存.txt";
  const memFs = new MemoryWorkspaceFs({ [path]: "変更前" });
  const kernel = createFileOnlyKernel(memFs, new MemoryBackupStore());
  const { change } = await kernel.writeTextSafe("agent", { path, text: "AI の変更" });
  assert.ok(change);
  const edited = new TextEncoder().encode("他のエディターで保存した内容");
  const writeText = memFs.writeText.bind(memFs);
  t.mock.method(memFs, "writeText", async (...args: Parameters<typeof writeText>) => {
    await memFs.writeBytes(path, edited);
    return writeText(...args);
  });
  await assert.rejects(() => kernel.revertTextChange("human", change.id));
  assert.deepEqual((await memFs.readBytes(path)).bytes, edited);
  assert.equal(change.reverted, false);
});

test("新規テキストの復元は削除前のバイト列を控え、控えに失敗した場合は再試行できる", async () => {
  const path = "新規.txt";
  const memFs = new MemoryWorkspaceFs();
  const backups = new MemoryBackupStore();
  const kernel = createFileOnlyKernel(memFs, backups);
  const { change } = await kernel.writeTextSafe("agent", {
    path,
    text: "AI の変更\n",
    eol: "crlf",
    bom: true,
  });
  assert.ok(change);
  const beforeRevert = new TextEncoder().encode("\uFEFFAI の変更\r\n");
  backups.failWith = "空き容量が足りません";
  await assert.rejects(() => kernel.revertTextChange("human", change.id), /空き容量/);
  assert.deepEqual((await memFs.readBytes(path)).bytes, beforeRevert);
  assert.equal(change.reverted, false);

  backups.failWith = null;
  assert.equal((await kernel.revertTextChange("human", change.id)).reverted, true);
  assert.equal(await memFs.exists(path), false);
  await kernel.revertTextChange("human", change.id);
  const [entry, ...others] = await backups.listBackups(memFs.id, path);
  assert.ok(entry);
  assert.equal(others.length, 0);
  assert.deepEqual(await backups.readBackup(memFs.id, path, entry.id), beforeRevert);
});

test("新規テキストの復元は、控えを保存している間に変わったファイルを保護する", async (t) => {
  const path = "新規.txt";
  const memFs = new MemoryWorkspaceFs();
  const backups = new MemoryBackupStore();
  const kernel = createFileOnlyKernel(memFs, backups);
  const saveBackup = backups.saveBackup.bind(backups);
  const edited = new TextEncoder().encode("控えの保存中に追記した内容");
  t.mock.method(
    backups,
    "saveBackup",
    async (workspaceId: string, path: string, bytes: Uint8Array) => {
      const result = await saveBackup(workspaceId, path, bytes);
      await memFs.writeBytes(path, edited);
      return result;
    },
  );
  const { change } = await kernel.writeTextSafe("agent", { path, text: "AI の変更" });
  assert.ok(change);
  await assert.rejects(() => kernel.revertTextChange("human", change.id));
  assert.deepEqual((await memFs.readBytes(path)).bytes, edited);
  assert.equal(change.reverted, false);
});

test("削除の札は、ファイルもフォルダーの中身も控えてから消し、結果を実際どおりに伝える", async () => {
  const memFs = new MemoryWorkspaceFs({
    "メモ.txt": "メモ",
    "旧版/a.csv": "A",
    "旧版/細目/b.md": "B",
    "旧版/.git/config": "C",
    "残す/c.txt": "残す",
  });
  const backups = new MemoryBackupStore();
  const kernel = createFileOnlyKernel(memFs, backups);

  const fileCard = await kernel.proposeAction({
    kind: "delete_entry",
    summary: "不要なメモを消す",
    args: { path: "メモ.txt" },
  });
  assert.deepEqual(fileCard.details, [{ label: "削除対象", value: "メモ.txt" }]);
  const fileDone = await kernel.executeAction("human", fileCard.id);
  assert.equal(
    fileDone.resultMessage,
    "「メモ.txt」を削除しました（直前の内容を OPFS に控え保存）。",
  );
  assert.equal(await memFs.exists("メモ.txt"), false);
  assert.equal(await readLatestBackup(backups, memFs, "メモ.txt"), "メモ");

  // フォルダーは、消える中身の量を札に示し、配下のファイルを漏れなく控えてから消す
  const dirCard = await kernel.proposeAction({
    kind: "delete_entry",
    summary: "旧版を消す",
    args: { path: "旧版" },
  });
  assert.deepEqual(dirCard.details, [
    { label: "削除対象", value: "旧版" },
    {
      label: "中身",
      value: "フォルダー（配下のファイル 3 件・合計 3 B）。すべて控えてから削除します。",
    },
  ]);
  const dirDone = await kernel.executeAction("human", dirCard.id);
  assert.equal(
    dirDone.resultMessage,
    "フォルダー「旧版」を削除しました（配下のファイル 3 件を OPFS に控え保存）。",
  );
  assert.equal(await memFs.exists("旧版"), false);
  assert.equal(await readLatestBackup(backups, memFs, "旧版/a.csv"), "A");
  assert.equal(await readLatestBackup(backups, memFs, "旧版/細目/b.md"), "B");
  assert.equal(await readLatestBackup(backups, memFs, "旧版/.git/config"), "C");
  assert.equal(await memFs.exists("残す/c.txt"), true);
});

test("控えを保存できないときは上書き・削除を止め、利用者が選んだ場合だけ控えなしで続ける", async () => {
  const memFs = new MemoryWorkspaceFs({
    "メモ.txt": "メモ",
    "旧版/a.csv": "A",
    "旧版/b.csv": "B",
    "仕上表.csv": "新しい版",
    "保管/仕上表.csv": "古い版",
  });
  const backups = new MemoryBackupStore();
  const kernel = createFileOnlyKernel(memFs, backups);
  const read = async (p: string) => new TextDecoder().decode((await memFs.readBytes(p)).bytes);

  backups.failWith = "ブラウザーの保存領域の空き容量が足りません";

  // 削除: 控えを取れなければ消さない。札は閉じず、利用者の判断を待つ
  const fileCard = await kernel.proposeAction({
    kind: "delete_entry",
    summary: "メモを消す",
    args: { path: "メモ.txt" },
  });
  await assert.rejects(
    () => kernel.executeAction("human", fileCard.id),
    (error: unknown) =>
      error instanceof OperationError &&
      error.code === "conflict" &&
      /控えを保存できませんでした: ブラウザーの保存領域の空き容量が足りません。/.test(
        error.message,
      ),
  );
  assert.equal(fileCard.status, "pending");
  assert.equal(fileCard.conflict, "backup_failed");
  assert.match(fileCard.errorMessage ?? "", /まだ行っていません.*元に戻せません/);
  assert.equal(await read("メモ.txt"), "メモ");

  // 「もう一度試す」は控えなしにはならない。控えなしを選べるのは利用者だけ
  await assert.rejects(
    () => kernel.executeAction("human", fileCard.id),
    /控えを保存できませんでした/,
  );
  await assert.rejects(() => kernel.executeAction("agent", fileCard.id, { force: true }));
  assert.equal(await read("メモ.txt"), "メモ");

  const forced = await kernel.executeAction("human", fileCard.id, { force: true });
  assert.equal(forced.status, "executed");
  assert.equal(forced.conflict, undefined);
  assert.equal(forced.resultMessage, "「メモ.txt」を削除しました（控えは残していません）。");
  assert.equal(await memFs.exists("メモ.txt"), false);
  assert.equal(await readLatestBackup(backups, memFs, "メモ.txt"), null);

  // フォルダー: 途中で控えに失敗したら、中身を 1 つも消さない
  const dirCard = await kernel.proposeAction({
    kind: "delete_entry",
    summary: "旧版を消す",
    args: { path: "旧版" },
  });
  await assert.rejects(
    () => kernel.executeAction("human", dirCard.id),
    /控えを保存できませんでした/,
  );
  assert.equal(dirCard.conflict, "backup_failed");
  assert.equal(await read("旧版/a.csv"), "A");
  assert.equal(await read("旧版/b.csv"), "B");

  // 控えを取れるようになれば、「もう一度試す」で控えを取って実行される
  backups.failWith = null;
  const retried = await kernel.executeAction("human", dirCard.id);
  assert.match(retried.resultMessage ?? "", /配下のファイル 2 件を OPFS に控え保存/);
  assert.equal(await readLatestBackup(backups, memFs, "旧版/b.csv"), "B");

  // 上書きの確認と控えの失敗が続いた場合、それぞれを利用者が選んで初めて置き換わる
  backups.failWith = "このブラウザーでは控えの保存先（OPFS）を使えません";
  const renameCard = await kernel.proposeAction({
    kind: "rename_entry",
    summary: "保管フォルダーへ移す",
    args: { path: "仕上表.csv", to: "保管/仕上表.csv" },
  });
  await assert.rejects(() => kernel.executeAction("human", renameCard.id), /既にあります/);
  assert.equal(renameCard.conflict, "destination_exists");
  await assert.rejects(
    () => kernel.executeAction("human", renameCard.id, { force: true }),
    /控えを保存できませんでした/,
  );
  assert.equal(renameCard.status, "pending");
  assert.equal(renameCard.conflict, "backup_failed");
  assert.equal(await read("仕上表.csv"), "新しい版");
  assert.equal(await read("保管/仕上表.csv"), "古い版");

  const replaced = await kernel.executeAction("human", renameCard.id, { force: true });
  assert.equal(
    replaced.resultMessage,
    "既存の「保管/仕上表.csv」を「仕上表.csv」で置き換えました（控えは残していません）。",
  );
  assert.equal(await read("保管/仕上表.csv"), "新しい版");
});

test("控えを取りきれない大きなフォルダーは、札に示したうえで利用者に選ばせる", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i <= MAX_FOLDER_BACKUP_FILES; i++) files[`大量/f${i}.txt`] = "x";
  const memFs = new MemoryWorkspaceFs(files);
  const backups = new MemoryBackupStore();
  const kernel = createFileOnlyKernel(memFs, backups);

  const card = await kernel.proposeAction({
    kind: "delete_entry",
    summary: "まとめて消す",
    args: { path: "大量" },
  });
  assert.deepEqual(card.details.at(-1), {
    label: "注意",
    value: `フォルダーです。配下のファイルが ${MAX_FOLDER_BACKUP_FILES} 件を超えるため、控えを取りきれません。実行すると、控えなしで削除するかの確認に進みます。`,
    tone: "warn",
  });

  await assert.rejects(() => kernel.executeAction("human", card.id), /控えを取りきれません/);
  assert.equal(card.conflict, "backup_failed");
  assert.equal(await memFs.exists("大量/f0.txt"), true);
  assert.equal(
    await readLatestBackup(backups, memFs, "大量/f0.txt"),
    null,
    "中途半端な控えを残さない",
  );

  const done = await kernel.executeAction("human", card.id, { force: true });
  assert.equal(
    done.resultMessage,
    "フォルダー「大量」を中身ごと削除しました（控えは残していません）。",
  );
  assert.equal(await memFs.exists("大量"), false);
});

test("名前変更の札は、移動先の既存ファイルを利用者の選択なしに上書きしない", async () => {
  const memFs = new MemoryWorkspaceFs({
    "仕上表.csv": "新しい版",
    "保管/仕上表.csv": "古い版",
    "図面/a.txt": "A",
  });
  const backups = new MemoryBackupStore();
  const kernel = createFileOnlyKernel(memFs, backups);
  const read = async (p: string) => new TextDecoder().decode((await memFs.readBytes(p)).bytes);

  const card = await kernel.proposeAction({
    kind: "rename_entry",
    summary: "保管フォルダーへ移す",
    args: { path: "仕上表.csv", to: "保管/仕上表.csv" },
  });
  assert.deepEqual(card.details, [
    { label: "変更前", value: "仕上表.csv" },
    { label: "変更後", value: "保管/仕上表.csv" },
    {
      label: "注意",
      value: "「保管/仕上表.csv」は既にあります。実行すると上書きの確認に進みます。",
      tone: "warn",
    },
  ]);

  await assert.rejects(() => kernel.executeAction("human", card.id), /既にあります/);
  assert.equal(card.status, "pending");
  assert.equal(card.conflict, "destination_exists");
  assert.equal(await read("仕上表.csv"), "新しい版");
  assert.equal(await read("保管/仕上表.csv"), "古い版");

  // 上書きを選べるのは利用者だけ
  await assert.rejects(() => kernel.executeAction("agent", card.id, { force: true }));
  assert.equal(await read("保管/仕上表.csv"), "古い版");

  const done = await kernel.executeAction("human", card.id, { force: true });
  assert.equal(done.status, "executed");
  assert.match(done.resultMessage ?? "", /直前の内容を OPFS に控え保存/);
  assert.equal(await memFs.exists("仕上表.csv"), false);
  assert.equal(await read("保管/仕上表.csv"), "新しい版");
  assert.equal(await readLatestBackup(backups, memFs, "保管/仕上表.csv"), "古い版");

  // 既存フォルダーへの移動は混ぜ合わせず、上書きの選択肢も出さない
  const intoDir = await kernel.proposeAction({
    kind: "rename_entry",
    summary: "フォルダー名を変える",
    args: { path: "図面", to: "保管" },
  });
  assert.match(intoDir.details.at(-1)?.value ?? "", /上書きできません/);
  await assert.rejects(() => kernel.executeAction("human", intoDir.id), /既にあるフォルダー/);
  assert.equal(intoDir.status, "failed");
  assert.equal(await read("図面/a.txt"), "A");

  // 空いている移動先には注意書きを出さず、そのまま実行できる
  const free = await kernel.proposeAction({
    kind: "rename_entry",
    summary: "名前を変える",
    args: { path: "図面/a.txt", to: "図面/b.txt" },
  });
  assert.equal(free.details.length, 2);
  await kernel.executeAction("human", free.id);
  assert.equal(await read("図面/b.txt"), "A");
});

test("store: false 向け画像プルーニングが直近 2 枚を残し古い画像を要約へ置換する", () => {
  const makeImgResult = (id: string): AgentInputItem =>
    ({
      type: "function_call_result",
      callId: id,
      name: "drawing_render",
      status: "completed",
      output: [
        { type: "text", text: `meta:${id}` },
        { type: "image", image: { data: `BASE64_${id}`, mediaType: "image/png" } },
      ],
    }) as unknown as AgentInputItem;

  const history = [makeImgResult("1"), makeImgResult("2"), makeImgResult("3"), makeImgResult("4")];
  const pruned = pruneOldImagesFromInputItems(history, 2) as unknown as Array<{
    output: Array<{ type: string; text?: string; image?: { data: string } }>;
  }>;

  // 1, 2 は省略テキストへ置換、3, 4 は画像維持
  assert.equal(pruned[0]?.output[1]?.type, "text");
  assert.equal(pruned[1]?.output[1]?.type, "text");
  assert.equal(pruned[2]?.output[1]?.type, "image");
  assert.equal(pruned[2]?.output[1]?.image?.data, "BASE64_3");
  assert.equal(pruned[3]?.output[1]?.type, "image");
  assert.equal(pruned[3]?.output[1]?.image?.data, "BASE64_4");
});
