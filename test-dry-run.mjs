import assert from 'node:assert/strict';
import { scanCodex, parseCodexSessionFile } from './src/codex-parser.js';
import { scanClaude, parseClaudeSessionFile } from './src/claude-parser.js';
import { buildDshSessionSeed } from './src/dsh-converter.js';

async function main() {
  console.log('1) Dry-run scanning ~/.codex and ~/.claude (read-only)...');
  const codex = await scanCodex();
  const claude = await scanClaude();
  console.log(`Codex: ${codex.workspaces.length} workspaces, ${codex.workspaces.reduce((a, w) => a + w.sessions.length, 0)} sessions`);
  for (const w of codex.workspaces) {
    console.log(`  [Codex] ${w.title} | exists=${w.dirExists} | path=${w.primaryPath} | linked=${w.linkedPaths.length} | sessions=${w.sessions.length}`);
  }
  console.log(`Claude: ${claude.workspaces.length} workspaces, ${claude.workspaces.reduce((a, w) => a + w.sessions.length, 0)} sessions`);
  for (const w of claude.workspaces) {
    console.log(`  [Claude] ${w.title} | exists=${w.dirExists} | path=${w.primaryPath} | sessions=${w.sessions.length}`);
  }

  console.log('2) Converting every discovered session into DSH seed events and verifying invariants...');
  let totalConverted = 0;
  const mockAttachments = {
    async saveImage({ mediaType, name }) {
      return { attachmentId: 'sha256:0000', mediaType, name, bytes: 16 };
    },
  };

  const checkSeed = (label, seed) => {
    assert.ok(seed.events.length > 0, `${label}: empty events`);
    let lastTime = 0;
    for (let i = 0; i < seed.events.length; i++) {
      const ev = seed.events[i];
      assert.equal(ev.seq, i, `${label}: non-contiguous seq at ${i}`);
      assert.ok(ev.time >= lastTime, `${label}: decreasing time at ${i}`);
      lastTime = ev.time;
    }
    const hasSystemHead = seed.events.some((e) => e.type === 'system/message' && e.surfaceOp === 'append');
    assert.ok(hasSystemHead, `${label}: missing system head`);
    const hasUser = seed.events.some((e) => e.type === 'user/message' && e.surfaceOp === 'append');
    assert.ok(hasUser, `${label}: missing user message`);
    // Ensure tool/result sourceEventSeqs point to a tool/call
    for (const ev of seed.events) {
      if (ev.type === 'tool/result') {
        assert.ok(Array.isArray(ev.sourceEventSeqs) && ev.sourceEventSeqs.length === 1, `${label}: tool/result missing sourceEventSeqs`);
        const ref = seed.events[ev.sourceEventSeqs[0]];
        assert.equal(ref?.type, 'tool/call', `${label}: sourceEventSeqs does not reference tool/call`);
        assert.equal(ref.data.callId, ev.data.message.toolCallId, `${label}: callId mismatch`);
      }
    }
    totalConverted++;
  };

  for (const w of codex.workspaces) {
    for (const s of w.sessions) {
      const parsed = await parseCodexSessionFile(s.filePath, { archived: s.archived, indexEntry: { title: s.title, updatedAt: s.updatedAt } });
      const seed = await buildDshSessionSeed(parsed, { attachments: mockAttachments });
      checkSeed(`codex:${s.sourceSessionId}`, seed);
    }
  }
  for (const w of claude.workspaces) {
    for (const s of w.sessions) {
      const parsed = await parseClaudeSessionFile(s.filePath);
      const seed = await buildDshSessionSeed(parsed, { attachments: mockAttachments });
      checkSeed(`claude:${s.sourceSessionId}`, seed);
    }
  }

  console.log(`ALL PASSED: ${totalConverted} real sessions converted & verified with zero errors.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
