# Conditional migration, deployment and rollback

The maintenance primitive is backfillProviderConfigRevisions(limit, after?) in packages/database/src/provider-config-revision-backfill.ts. A caller explicitly connects to its intended standalone MongoDB and invokes one page. There is no startup hook. Review the resolved database name and deployment before any operational invocation. Only dedicated disposable test databases were used here.

Example invocation within an already connected, authorized maintenance session:

```js
import { backfillProviderConfigRevisions } from './packages/database/dist/provider-config-revision-backfill.js';
let after;
do {
  const page = await backfillProviderConfigRevisions(100, after);
  console.log({ scanned: page.scanned, matched: page.matched, modified: page.modified,
    skipped: page.skipped, invalid: page.invalid, failed: page.failed });
  if (page.failed) throw new Error('Review batch failures and rerun this page');
  after = page.next;
} while (after);
```

Each page scans up to 1–1,000 documents in ascending ObjectId order and projects ID, tenant and revision only. Matched counts missing fields seen in the page; modified counts acknowledged inserts of a revision. Skipped includes valid or malformed existing fields and lost conditional updates. Invalid is the malformed subset. Failed counts exceptions attempting a document update; read failures propagate. Each raw collection update includes tenant, ID and missing-field predicates and only sets configRevision. It preserves ciphertext, timestamps and all remaining fields. An interrupted or uncertain run can restart at the previous page or from the beginning. An additional full pass handles documents inserted behind a saved cursor. Invalid rows require separate review.

Deploy writers first, verify every writer including maintenance tools, then optionally backfill. Deploy revision-aware readers and verify binding before considering passive health capture. A legacy writer can preserve a syntactically valid revision while changing the key; disable future revision-dependent observation and enforcement before rolling back any writer. Inventory all affected documents and regenerate/invalidate their revisions with a reviewed conditional procedure before enabling those features again. This missing-only backfill intentionally cannot repair a stale valid token. No rollout automation, production migration or staging validation was performed.
