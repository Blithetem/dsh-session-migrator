import { randomUUID } from 'node:crypto';
import { normalizeTitle, SESSION_FORMAT_VERSION } from './common.js';

/**
 * Convert a parsed Codex or Claude session into DSH seed events
 * (contiguous seq from 0, non-decreasing timestamps, surfaceOp: 'append').
 */
export async function buildDshSessionSeed(parsed, options = {}) {
  const createId = options.createId || (() => randomUUID());
  const attachments = options.attachments || null;
  const warn = options.warn || (() => {});

  const events = [];
  let time = Number.isFinite(parsed.createdAt) ? Math.trunc(parsed.createdAt) : Date.now();

  const advanceTime = (t) => {
    if (typeof t === 'number' && Number.isFinite(t)) {
      time = Math.max(time, Math.trunc(t));
    }
  };

  const add = (ev) => {
    const seq = events.length;
    events.push({ ...ev, seq, time });
    return seq;
  };

  const providerName = parsed.source === 'codex' ? 'codex-import' : 'claude-import';
  const title = normalizeTitle(parsed.title, 120);

  let turnNum = 0;
  for (const turn of parsed.turns || []) {
    turnNum += 1;
    advanceTime(turn.time || turn.user?.time);
    add({ type: 'turn/start', data: { turn: turnNum } });

    let stepNum = 1;
    add({ type: 'step/start', data: { turn: turnNum, step: stepNum } });

    if (turnNum === 1) {
      // Hold surface node 0 with an empty system head so resumed Agents replace it cleanly
      add({
        type: 'system/message',
        data: {
          turn: turnNum,
          step: stepNum,
          message: {
            id: createId(),
            role: 'system',
            content: [],
            source: { kind: 'system-prompt' },
          },
        },
        surfaceOp: 'append',
      });
    }

    // Build user content blocks (images first, then text)
    const userBlocks = [];
    for (const img of turn.user?.images || []) {
      if (attachments && typeof attachments.saveImage === 'function') {
        try {
          const ref = await attachments.saveImage({
            data: new Uint8Array(img.data),
            mediaType: img.mediaType,
            name: img.name || 'image.png',
          });
          userBlocks.push({ type: 'image', attachment: ref });
        } catch (err) {
          warn(`dsh-session-migrator: failed to store image: ${err?.message || err}`);
        }
      }
    }
    const userText = typeof turn.user?.text === 'string' ? turn.user.text : '';
    if (userText.trim().length > 0) {
      userBlocks.push({ type: 'text', text: userText });
    } else if (userBlocks.length === 0) {
      userBlocks.push({ type: 'text', text: '' });
    }

    add({
      type: 'user/message',
      data: {
        id: createId(),
        role: 'user',
        content: userBlocks,
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    });

    const validSteps = (turn.steps || []).filter(
      (s) => (s.content && s.content.length > 0) || (s.calls && s.calls.length > 0)
    );

    if (validSteps.length === 0) {
      add({ type: 'step/end', data: { turn: turnNum, step: stepNum } });
      add({
        type: 'turn/end',
        data: {
          turn: turnNum,
          reason: turn.aborted
            ? { kind: 'interrupted' }
            : { kind: 'completed' },
        },
      });
    } else {
      for (let i = 0; i < validSteps.length; i++) {
        const st = validSteps[i];
        if (i > 0) {
          stepNum += 1;
          advanceTime(st.time);
          add({ type: 'step/start', data: { turn: turnNum, step: stepNum } });
        } else {
          advanceTime(st.time);
        }

        const msgBlocks = [];
        for (const blk of st.content || []) {
          if (blk.type === 'reasoning' && blk.text) {
            msgBlocks.push({ type: 'reasoning', text: blk.text });
          } else if (blk.type === 'text' && blk.text) {
            msgBlocks.push({ type: 'text', text: blk.text });
          }
        }

        const mintedCalls = [];
        for (const call of st.calls || []) {
          const callId = createId();
          const callBlock = {
            type: 'tool-call',
            id: callId,
            name: String(call.name || 'tool'),
            arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
          };
          msgBlocks.push(callBlock);
          mintedCalls.push({ callBlock, call });
        }

        add({
          type: 'assistant/message',
          data: {
            turn: turnNum,
            step: stepNum,
            message: {
              id: createId(),
              role: 'assistant',
              content: msgBlocks,
              source: {
                kind: 'model',
                provider: providerName,
                model: st.model || parsed.model || providerName,
              },
            },
            stream: [],
          },
          surfaceOp: 'append',
        });

        const callSeqs = [];
        for (const { callBlock } of mintedCalls) {
          const seq = add({
            type: 'tool/call',
            data: {
              turn: turnNum,
              step: stepNum,
              callId: callBlock.id,
              name: callBlock.name,
              arguments: callBlock.arguments,
            },
          });
          callSeqs.push(seq);
        }

        for (let ci = 0; ci < mintedCalls.length; ci++) {
          const { callBlock, call } = mintedCalls[ci];
          const resultText = typeof call.resultText === 'string' ? call.resultText : '';
          add({
            type: 'tool/result',
            data: {
              turn: turnNum,
              step: stepNum,
              message: {
                id: createId(),
                role: 'tool',
                content: [{ type: 'text', text: resultText }],
                isError: Boolean(call.isError),
                source: { kind: 'tool', callId: callBlock.id },
                toolCallId: callBlock.id,
              },
            },
            surfaceOp: 'append',
            sourceEventSeqs: [callSeqs[ci]],
          });
        }

        if (i < validSteps.length - 1) {
          add({ type: 'step/end', data: { turn: turnNum, step: stepNum } });
        }
      }

      add({ type: 'step/end', data: { turn: turnNum, step: stepNum } });
      add({
        type: 'turn/end',
        data: {
          turn: turnNum,
          reason: turn.aborted ? { kind: 'interrupted' } : { kind: 'completed' },
        },
      });
    }

    if (turnNum === 1 && title) {
      add({
        type: 'session/title',
        data: { title, messageSeqs: [], source: { kind: 'user' } },
      });
    }
  }

  if (turnNum === 0) {
    throw new Error('Session contains no importable turns');
  }

  return {
    title,
    createdAt: events[0].time,
    events,
    formatVersion: SESSION_FORMAT_VERSION,
  };
}
