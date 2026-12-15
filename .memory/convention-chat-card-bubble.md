# Chat cards are reply bubbles with a one-line settled state

Every confirm card in the desktop chat renders inside `CardRow` (`components/chat/CardBubble.tsx`):
a reply row behind the asker's avatar (Bean, or the CLI for DelegateCard), styled by the
`.bean-delegate-row > .bean-chat-stack > .bean-card` bubble rule. Its first line is `cardHead(title,
meta, status)`; once acted on, the card drops its action buttons and shows `cardStatus(label, tone)`
(dot + word) at the end of that line — never a row of disabled "Saved"/"Cancelled" buttons. A new
card kind follows the same shape; tests read the state from `[role=status]`.
