import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { readScene } from "@zumen-jp/zumen";
import { parseProfileAsset, type ZumenAssetLoader } from "../src/kernel/drawing/assets";
import { DirectZumenEngineFactory } from "../src/kernel/drawing/engine";
import {
  buildSampleWorkspaceFiles,
  SAMPLE_DRAWING_PATH,
  SAMPLE_SCHEDULE_PATH,
} from "../src/kernel/drawing/sample-dxf";
import { BackupError, MemoryBackupStore } from "../src/kernel/fs/backup";
import { MemoryWorkspaceFs } from "../src/kernel/fs/opfs-fs";
import { WorkspaceExistsError } from "../src/kernel/fs/types";
import { BrowserKernel } from "../src/kernel/operations/kernel";

const ROOT = path.resolve(import.meta.dirname, "..");

function createTestAssetLoader(): ZumenAssetLoader {
  return {
    async loadCatalogBytes() {
      const buf = await fs.readFile(path.join(ROOT, "public/assets/zumen/catalog/ja.json"));
      return new Uint8Array(buf);
    },
    async listProfiles() {
      const slug = "mlit-cad/2025-12";
      const buf = await fs.readFile(
        path.join(ROOT, "public/assets/zumen/profiles", slug, "profile.json"),
      );
      const parsed = parseProfileAsset(slug, new Uint8Array(buf));
      return parsed ? [parsed] : [];
    },
  };
}

test("実 zumen WASM で図面の開閉・シーン・PNG圧縮・計測・照合・変更案適用・Undo/Redo・保存が通る", async () => {
  const memFs = new MemoryWorkspaceFs(buildSampleWorkspaceFiles());
  const engineFactory = new DirectZumenEngineFactory(async () => {
    const buf = await fs.readFile(
      path.join(ROOT, "node_modules/@zumen-jp/zumen/zumen_abi1_drawing.wasm"),
    );
    return new Uint8Array(buf);
  });

  const backups = new MemoryBackupStore();
  const kernel = new BrowserKernel({
    fs: memFs,
    engineFactory,
    assets: createTestAssetLoader(),
    backups,
  });

  try {
    // 1. 開く・レイヤ・要素・日本語テキスト復号・対になる仕上表 CSV
    const opened = await kernel.drawings.open(SAMPLE_DRAWING_PATH);
    assert.equal(opened.format, "dxf");
    assert.equal(opened.diagnostics.filter((d) => d.severity === "error").length, 0);
    assert.ok(opened.tables.layers.some((l) => l.name === "A-WALL-EXT"));
    assert.ok(opened.tables.layers.some((l) => l.name === "A-STR-COL"));
    assert.ok(opened.tables.layers.some((l) => l.name === "A-STAIR"));
    assert.ok(opened.tables.layers.some((l) => l.name === "A-DIM"));
    assert.ok(opened.tables.layers.some((l) => l.name === "A-FRAME"));

    const ents = await kernel.drawings.entities(SAMPLE_DRAWING_PATH, { limit: 1000 });
    assert.ok(ents.total >= 200, `expected >= 200 entities, got ${ents.total}`);
    const texts = await kernel.drawings.entities(SAMPLE_DRAWING_PATH, {
      kinds: ["text"],
      limit: 200,
    });
    const textValues = texts.items.map((e) =>
      e.geometry?.shape === "text" ? e.geometry.content : "",
    );
    assert.ok(textValues.includes("1階平面図"), "日本語図面名称 TEXT が復号されていること");
    assert.ok(textValues.includes("執務室"), "日本語室名 TEXT が復号されていること");

    const equipEnts = await kernel.drawings.entities(SAMPLE_DRAWING_PATH, {
      layers: ["A-EQUIP"],
      kinds: ["circle"],
      limit: 50,
    });
    const circle = equipEnts.items.find((e) => e.kind === "circle");
    assert.ok(circle?.hash);

    const schedule = await kernel.readSpreadsheet(SAMPLE_SCHEDULE_PATH);
    assert.ok(schedule.sheets[0] && schedule.sheets[0].rows >= 20);

    // 2. シーン生成と読み取り
    const sceneBundle = await kernel.drawings.scene(SAMPLE_DRAWING_PATH, opened.defaultPlace);
    assert.ok(sceneBundle.result.counts.lines > 200);
    assert.ok(sceneBundle.result.counts.texts >= 30);
    const parsedScene = readScene(sceneBundle.blob);
    assert.ok(parsedScene.chunks > 0);

    // 3. PNG レンダリングとブラウザ標準 CompressionStream による再圧縮
    const rendered = await kernel.drawings.renderPng(SAMPLE_DRAWING_PATH, {
      width: 640,
      height: 480,
    });
    assert.equal(rendered.png[0], 0x89);
    assert.equal(rendered.png[1], 0x50);
    assert.ok(rendered.png.byteLength < 150_000);

    // 4. コア measure による実寸計測（X1-X4 全長 14,400 mm）
    const dist = await kernel.drawings.measure(SAMPLE_DRAWING_PATH, {
      quantity: "distance",
      first: { kind: "point", position: { x: 0, y: 0 } },
      second: { kind: "point", position: { x: 14400, y: 0 } },
    });
    assert.equal(dist.value, 14400);

    // 5. MLIT CAD 基準照合
    const report = await kernel.drawings.check(SAMPLE_DRAWING_PATH, "mlit-cad");
    assert.equal(report.profile.id, "mlit-cad");
    assert.ok(report.totalFindings >= 0);

    // 6. エージェント変更案（propose ではライブ文書が変わらないこと）
    const proposal = await kernel.drawings.propose(SAMPLE_DRAWING_PATH, {
      summary: "応接室の円形テーブルを X+350 移動",
      edits: [
        {
          kind: "transform",
          id: circle.id,
          hash: circle.hash,
          matrix: [1, 0, 350, 0, 1, 0],
        },
      ],
    });
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.appliedCount, 1);
    assert.equal(kernel.drawings.getProposal(SAMPLE_DRAWING_PATH, proposal.id)?.status, "pending");
    assert.deepEqual(kernel.drawings.getDirtyPaths(), []);

    const beforeApply = await kernel.drawings.open(SAMPLE_DRAWING_PATH);
    assert.equal(beforeApply.dirty, false);
    assert.equal(beforeApply.hash, opened.hash);

    // 7. 人間による適用 -> Undo -> Redo -> 保存
    const applied = await kernel.drawings.applyProposal(SAMPLE_DRAWING_PATH, proposal.id);
    assert.equal(applied.dirty, true);
    assert.equal(kernel.drawings.getProposal(SAMPLE_DRAWING_PATH, proposal.id)?.status, "applied");
    assert.deepEqual(kernel.drawings.getDirtyPaths(), [SAMPLE_DRAWING_PATH]);
    assert.equal(applied.canUndo, true);
    assert.notEqual(applied.hash, opened.hash);

    const undone = await kernel.drawings.undo(SAMPLE_DRAWING_PATH);
    assert.equal(undone.dirty, false);
    assert.deepEqual(kernel.drawings.getDirtyPaths(), []);
    assert.equal(undone.hash, opened.hash);

    const redone = await kernel.drawings.redo(SAMPLE_DRAWING_PATH);
    assert.equal(redone.dirty, true);
    assert.equal(redone.hash, applied.hash);

    // エージェントは action_propose の実行を拒否されること
    const saveCard = await kernel.proposeAction({
      kind: "save_drawing",
      summary: `${SAMPLE_DRAWING_PATH} を保存`,
      args: { path: SAMPLE_DRAWING_PATH },
    });
    await assert.rejects(() => kernel.executeAction("agent", saveCard.id));

    // 人間だけが確認の札を実行して保存できる
    const beforeSave = (await memFs.readBytes(SAMPLE_DRAWING_PATH)).bytes;
    const executed = await kernel.executeAction("human", saveCard.id);
    assert.equal(executed.status, "executed");
    assert.match(executed.resultMessage ?? "", /直前の内容を OPFS に控え保存/);
    const savedBackups = await backups.listBackups(memFs.id, SAMPLE_DRAWING_PATH);
    assert.equal(savedBackups.length, 1);
    assert.deepEqual(
      await backups.readBackup(memFs.id, SAMPLE_DRAWING_PATH, savedBackups[0]?.id ?? ""),
      beforeSave,
      "保存の直前の内容が控えに残る",
    );
    const afterSave = await kernel.drawings.open(SAMPLE_DRAWING_PATH, { fresh: true });
    assert.equal(afterSave.dirty, false);
    assert.equal(afterSave.hash, applied.hash);

    // 8. 確認の札: 実引数の明細・force の拒否・保存の競合は利用者だけが上書きを選べる
    assert.deepEqual(saveCard.details, [{ label: "上書き先", value: SAMPLE_DRAWING_PATH }]);
    await assert.rejects(
      () =>
        kernel.proposeAction({
          kind: "save_drawing",
          summary: "保存",
          args: { path: SAMPLE_DRAWING_PATH, force: true },
        }),
      /force は指定できません/,
    );

    const conflictCard = await kernel.proposeAction({
      kind: "save_drawing",
      summary: "保存",
      args: { path: SAMPLE_DRAWING_PATH },
    });
    // 競合が示される前は、利用者であっても force を選べない
    await assert.rejects(
      () => kernel.executeAction("human", conflictCard.id, { force: true }),
      /問題が示された確認の札でだけ/,
    );

    // 外部アプリによる書き換えを模擬する（内容は同じでも版が変わる）
    const external = await memFs.readBytes(SAMPLE_DRAWING_PATH);
    await memFs.writeBytes(SAMPLE_DRAWING_PATH, external.bytes);

    await assert.rejects(
      () => kernel.executeAction("human", conflictCard.id),
      /外で変更されています/,
    );
    assert.equal(conflictCard.status, "pending", "競合では札を閉じず、利用者の判断を待つ");
    assert.equal(conflictCard.conflict, "changed_outside");
    assert.match(conflictCard.errorMessage ?? "", /外で行われた変更は失われます/);

    await assert.rejects(() => kernel.executeAction("agent", conflictCard.id, { force: true }));
    assert.equal(conflictCard.status, "pending");

    const forced = await kernel.executeAction("human", conflictCard.id, { force: true });
    assert.equal(forced.status, "executed");
    assert.equal(forced.conflict, undefined);
    assert.equal(forced.errorMessage, undefined);
    assert.match(forced.resultMessage ?? "", /外での変更を破棄して/);

    // 9. 書き出し・新規作成は、同名の既存ファイルを黙って上書きしない
    const exportTarget = "書き出し/plan.svg";
    const firstExport = await kernel.proposeAction({
      kind: "export_drawing",
      summary: "SVG を書き出す",
      args: { path: SAMPLE_DRAWING_PATH, targetPath: exportTarget, format: "svg" },
    });
    assert.equal(
      firstExport.details.some((d) => d.tone === "warn"),
      false,
      "空いている書き出し先には注意書きを出さない",
    );
    await kernel.executeAction("human", firstExport.id);
    const exportedOnce = (await memFs.readBytes(exportTarget)).bytes;
    assert.ok(exportedOnce.byteLength > 0);

    // 利用者が手を入れた既存ファイルを模擬する
    const userEdited = new TextEncoder().encode("利用者が編集した内容");
    await memFs.writeBytes(exportTarget, userEdited);

    const secondExport = await kernel.proposeAction({
      kind: "export_drawing",
      summary: "SVG を書き出す",
      args: { path: SAMPLE_DRAWING_PATH, targetPath: exportTarget, format: "svg" },
    });
    assert.deepEqual(secondExport.details.at(-1), {
      label: "注意",
      value: `「${exportTarget}」は既にあります。実行すると上書きの確認に進みます。`,
      tone: "warn",
    });
    await assert.rejects(() => kernel.executeAction("human", secondExport.id), /既にあります/);
    assert.equal(secondExport.status, "pending");
    assert.equal(secondExport.conflict, "destination_exists");
    assert.deepEqual(
      (await memFs.readBytes(exportTarget)).bytes,
      userEdited,
      "確認なしでは既存ファイルに触れない",
    );

    const overwritten = await kernel.executeAction("human", secondExport.id, { force: true });
    assert.equal(overwritten.status, "executed");
    assert.match(overwritten.resultMessage ?? "", /直前の内容を OPFS に控え保存/);
    const exportBackups = await backups.listBackups(memFs.id, exportTarget);
    assert.deepEqual(
      await backups.readBackup(memFs.id, exportTarget, exportBackups[0]?.id ?? ""),
      userEdited,
      "上書きされた内容が控えに残る",
    );
    assert.notDeepEqual((await memFs.readBytes(exportTarget)).bytes, userEdited);

    // 人の操作（画面の書き出し）も既定では上書きしない
    await assert.rejects(
      () => kernel.drawings.exportDrawing(SAMPLE_DRAWING_PATH, exportTarget, "svg"),
      WorkspaceExistsError,
    );
    await assert.rejects(
      () => kernel.drawings.exportDrawing(SAMPLE_DRAWING_PATH, SAMPLE_DRAWING_PATH, "dxf"),
      /同じパス/,
    );

    // 既存の図面と同じパスへの新規作成で、図面が空の DXF に置き換わらない
    const beforeCreate = (await memFs.readBytes(SAMPLE_DRAWING_PATH)).bytes;
    const createCard = await kernel.proposeAction({
      kind: "create_drawing",
      summary: "新しい図面を作る",
      args: { path: SAMPLE_DRAWING_PATH },
    });
    assert.equal(createCard.details.at(-1)?.tone, "warn");
    await assert.rejects(() => kernel.executeAction("human", createCard.id), /既にあります/);
    assert.equal(createCard.conflict, "destination_exists");
    assert.deepEqual((await memFs.readBytes(SAMPLE_DRAWING_PATH)).bytes, beforeCreate);
    kernel.dismissAction("human", createCard.id);
    assert.equal(createCard.status, "dismissed");

    // フォルダーと同名の書き出し先は、上書きの選択肢を出さずに失敗として閉じる
    await memFs.mkdir("out.svg");
    const dirCard = await kernel.proposeAction({
      kind: "export_drawing",
      summary: "SVG を書き出す",
      args: { path: SAMPLE_DRAWING_PATH, targetPath: "out.svg", format: "svg" },
    });
    assert.match(dirCard.details.at(-1)?.value ?? "", /上書きできません/);
    await assert.rejects(() => kernel.executeAction("human", dirCard.id), /既にあるフォルダー/);
    assert.equal(dirCard.status, "failed");
    assert.equal(dirCard.conflict, undefined);

    // 10. 控えを保存できないときは保存を止め、利用者が選んだ場合だけ控えなしで保存する
    const diskBefore = await memFs.stat(SAMPLE_DRAWING_PATH);
    backups.failWith = "ブラウザーの保存領域の空き容量が足りません";
    const noBackupCard = await kernel.proposeAction({
      kind: "save_drawing",
      summary: "保存",
      args: { path: SAMPLE_DRAWING_PATH },
    });
    await assert.rejects(
      () => kernel.executeAction("human", noBackupCard.id),
      /控えを保存できませんでした: ブラウザーの保存領域の空き容量が足りません。/,
    );
    assert.equal(noBackupCard.status, "pending", "控えの失敗では札を閉じず、利用者の判断を待つ");
    assert.equal(noBackupCard.conflict, "backup_failed");
    assert.match(noBackupCard.errorMessage ?? "", /元に戻せません/);
    assert.equal(
      (await memFs.stat(SAMPLE_DRAWING_PATH)).version,
      diskBefore.version,
      "控えを取れないまま上書きしない",
    );
    await assert.rejects(() => kernel.executeAction("agent", noBackupCard.id, { force: true }));

    // 人の操作（画面の保存）も、控えを取れなければ止まる
    await assert.rejects(() => kernel.drawings.save(SAMPLE_DRAWING_PATH), BackupError);
    assert.equal((await memFs.stat(SAMPLE_DRAWING_PATH)).version, diskBefore.version);

    const savedWithoutBackup = await kernel.executeAction("human", noBackupCard.id, {
      force: true,
    });
    assert.equal(savedWithoutBackup.status, "executed");
    assert.match(savedWithoutBackup.resultMessage ?? "", /控えは残していません/);
    assert.notEqual((await memFs.stat(SAMPLE_DRAWING_PATH)).version, diskBefore.version);
    backups.failWith = null;
    await kernel.drawings.close(SAMPLE_DRAWING_PATH);
    assert.equal(kernel.drawings.getProposal(SAMPLE_DRAWING_PATH, proposal.id), undefined);
  } finally {
    await kernel.dispose();
  }
});
