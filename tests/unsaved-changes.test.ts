import assert from "node:assert/strict";
import test from "node:test";
import { getUnsavedPaths, listenForUnsavedChanges } from "../src/components/unsaved-changes";

test("未保存パスには背景のテキストと、タブに表示されていない編集中の図面も含める", () => {
  const tabs = [
    { kind: "text", path: "保存済み.txt", text: "a", savedText: "a" },
    { kind: "text", path: "編集中.txt", text: "ab", savedText: "a" },
    { kind: "drawing", path: "保存済み.dxf" },
  ] as const;
  const dirty = getUnsavedPaths(tabs, ["別の図面.dxf"]);
  assert.deepEqual(dirty, new Set(["編集中.txt", "別の図面.dxf"]));
});

test("ブラウザーの離脱確認は現在の未保存状態を参照し、保存後・購読解除後は表示しない", () => {
  const target = new EventTarget();
  let dirty = false;
  const stop = listenForUnsavedChanges(target, () => dirty);
  const canLeave = () => target.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  assert.equal(canLeave(), true);
  dirty = true;
  assert.equal(canLeave(), false);
  dirty = false;
  assert.equal(canLeave(), true);
  stop();
  dirty = true;
  assert.equal(canLeave(), true);
});
