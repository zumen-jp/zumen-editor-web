import assert from "node:assert/strict";
import test from "node:test";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatPane } from "../src/components/chat-pane";
import type { DrawingProposal } from "../src/kernel/drawing/types";

const proposal: DrawingProposal = {
  id: "proposal-1",
  path: "平面図.dxf",
  baseHash: "hash",
  summary: "壁を移動する",
  edits: [],
  status: "pending",
  createdAt: 1,
  appliedCount: 1,
  diagnostics: [],
  overlays: [],
};

function renderProposal(
  recorded: DrawingProposal,
  getLiveProposal: ComponentProps<typeof ChatPane>["getLiveProposal"],
) {
  const noop = () => {};
  return renderToStaticMarkup(
    createElement(ChatPane, {
      widthPx: 400,
      auth: {
        mode: "none",
        siwcConfigured: false,
        hasPlanUsageScope: false,
        user: null,
        expiresAt: null,
      },
      sessions: [],
      activeSessionId: "session",
      messages: [
        {
          id: "message",
          role: "assistant",
          items: [
            {
              kind: "tool",
              id: "call",
              name: "drawing_propose",
              status: "done",
              summary: "図面の確認",
              proposal: recorded,
            },
          ],
        },
      ],
      activeRun: null,
      attachment: null,
      getLiveProposal,
      actionsById: new Map(),
      onSelectSession: noop,
      onNewSession: noop,
      onDeleteSession: noop,
      onClearAttachment: noop,
      onSend: noop,
      onStop: noop,
      onAnswerQuestion: noop,
      onApplyProposal: noop,
      onDismissProposal: noop,
      onExecuteAction: noop,
      onDismissAction: noop,
      onRevertTextChange: async () => false,
      onOpenFile: noop,
      onOpenAuthDialog: noop,
    }),
  );
}

test("会話の未適用札は読み込み中は確認を待ち、再読込で失効したら操作を表示しない", () => {
  const loading = renderProposal(proposal, null);
  assert.match(loading, /確認中/);
  assert.doesNotMatch(loading, /失効|図面へ当てる|退ける/);

  const expired = renderProposal(proposal, () => undefined);
  assert.match(expired, /失効/);
  assert.match(expired, /壁を移動する/);
  assert.doesNotMatch(expired, /未適用|図面へ当てる|退ける/);
});

test("図面に残る変更案の最新状態を表示し、処理済みの履歴を保持する", () => {
  const pending = renderProposal(proposal, (path, id) => {
    assert.equal(path, proposal.path);
    assert.equal(id, proposal.id);
    return proposal;
  });
  assert.match(pending, /図面へ当てる/);
  assert.match(pending, /退ける/);

  const applied = renderProposal(proposal, () => ({ ...proposal, status: "applied" }));
  assert.match(applied, /適用済み/);
  assert.doesNotMatch(applied, /図面へ当てる|退ける/);
  const dismissed = renderProposal({ ...proposal, status: "dismissed" }, () => undefined);
  assert.match(dismissed, /却下済み/);
  assert.doesNotMatch(dismissed, /失効|図面へ当てる|退ける/);
});
