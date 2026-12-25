import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SUGGESTION_OUTCOMES,
  ensureSuggestionSchema,
  listSuggestionOutcomes,
  recordSuggestionOutcome,
  relabelSuggestionOutcome,
  suggestionStats,
} from '../src/infra/db/suggestions.mjs';
import { SCHEMA_VERSION, createFixture } from './fixtures/schema.mjs';

describe('suggestions db (brain_suggestion_outcomes)', () => {
  it('creates table with required columns without changing user_version and is idempotent', () => {
    const db = createFixture();
    try {
      ensureSuggestionSchema(db);
      ensureSuggestionSchema(db);

      const version = db.prepare('PRAGMA user_version').get().user_version;
      assert.equal(version, SCHEMA_VERSION);

      const cols = db
        .prepare("PRAGMA table_info('brain_suggestion_outcomes')")
        .all()
        .map((c) => c.name);

      for (const expected of [
        'id',
        'session_id',
        'goal_id',
        'turn_id',
        'artifact_id',
        'rev',
        'outcome',
        'option',
        'followed_recommended',
        'reasons_json',
        'relabel',
        'created_at',
      ]) {
        assert.ok(cols.includes(expected), `missing column ${expected}`);
      }
    } finally {
      db.close();
    }
  });

  it('returns empty list and zeroed stats when table does not exist yet', () => {
    const db = createFixture();
    try {
      assert.deepEqual(listSuggestionOutcomes(db), []);
      const stats = suggestionStats(db);
      assert.equal(stats.shown, 0);
      assert.equal(stats.eligible, 0);
      assert.equal(stats.followed, 0);
      assert.equal(stats.neutral, 0);
      assert.equal(stats.followRate, null);
    } finally {
      db.close();
    }
  });

  it('records outcomes idempotently per session + artifact + rev', () => {
    const db = createFixture();
    try {
      const first = recordSuggestionOutcome(db, {
        sessionId: 'sess-1',
        goalId: 173,
        turnId: 42,
        artifactId: 'retry_review',
        rev: 1,
        outcome: 'accepted',
        option: '24h',
        reasons: ['accept_defaults'],
        now: '2026-12-25T10:00:00.000Z',
      });

      assert.equal(first.sessionId, 'sess-1');
      assert.equal(first.goalId, 173);
      assert.equal(first.turnId, 42);
      assert.equal(first.artifactId, 'retry_review');
      assert.equal(first.rev, 1);
      assert.equal(first.outcome, 'accepted');
      assert.equal(first.option, '24h');
      assert.equal(first.followedRecommended, true);
      assert.deepEqual(first.reasons, ['accept_defaults']);
      assert.equal(first.relabel, null);
      assert.equal(first.effectiveOutcome, 'accepted');
      assert.equal(first.createdAt, '2026-12-25T10:00:00.000Z');

      // Duplicate key should preserve the first record unchanged.
      const dup = recordSuggestionOutcome(db, {
        sessionId: 'sess-1',
        goalId: 999,
        turnId: 99,
        artifactId: 'retry_review',
        rev: 1,
        outcome: 'redirect',
        option: 'something_else',
        reasons: ['duplicate_attempt'],
        now: '2026-12-25T10:05:00.000Z',
      });
      assert.deepEqual(dup, first);

      // Different rev, artifact, or session creates distinct rows.
      const rev2 = recordSuggestionOutcome(db, {
        sessionId: 'sess-1',
        goalId: 173,
        artifactId: 'retry_review',
        rev: 2,
        outcome: 'other_choice',
        option: '48h',
        now: '2026-12-25T10:06:00.000Z',
      });
      const otherArt = recordSuggestionOutcome(db, {
        sessionId: 'sess-1',
        goalId: 173,
        artifactId: 'other_review',
        rev: 1,
        outcome: 'changed_mind',
        now: '2026-12-25T10:07:00.000Z',
      });
      const otherSess = recordSuggestionOutcome(db, {
        sessionId: 'sess-2',
        goalId: 174,
        artifactId: 'retry_review',
        rev: 1,
        outcome: 'unclear',
        now: '2026-12-25T10:08:00.000Z',
      });

      assert.equal(rev2.followedRecommended, false);
      assert.equal(otherArt.followedRecommended, null);
      assert.equal(otherSess.followedRecommended, null);

      const all = listSuggestionOutcomes(db);
      assert.equal(all.length, 4);
      assert.deepEqual(
        all.map((r) => r.id),
        [otherSess.id, otherArt.id, rev2.id, first.id],
      );
    } finally {
      db.close();
    }
  });

  it('derives followedRecommended default and preserves explicit override and relabel across duplicate inserts', () => {
    const db = createFixture();
    try {
      const chatAnswer = recordSuggestionOutcome(db, {
        sessionId: 'sess-a',
        artifactId: 'card-1',
        rev: 1,
        outcome: 'answered_in_chat',
        now: '2026-12-25T11:00:00.000Z',
      });
      assert.equal(chatAnswer.followedRecommended, true);

      const redir = recordSuggestionOutcome(db, {
        sessionId: 'sess-a',
        artifactId: 'card-2',
        rev: 1,
        outcome: 'redirect',
        now: '2026-12-25T11:01:00.000Z',
      });
      assert.equal(redir.followedRecommended, false);

      const relabeled = relabelSuggestionOutcome(db, redir.id, 'changed_mind');
      assert.equal(relabeled.outcome, 'redirect');
      assert.equal(relabeled.relabel, 'changed_mind');
      assert.equal(relabeled.effectiveOutcome, 'changed_mind');

      // Re-recording the same key must not wipe the manual relabel.
      const reRecorded = recordSuggestionOutcome(db, {
        sessionId: 'sess-a',
        artifactId: 'card-2',
        rev: 1,
        outcome: 'accepted',
        now: '2026-12-25T11:02:00.000Z',
      });
      assert.equal(reRecorded.outcome, 'redirect');
      assert.equal(reRecorded.relabel, 'changed_mind');
      assert.equal(reRecorded.effectiveOutcome, 'changed_mind');

      // Clearing relabel restores the rule-assigned outcome.
      const cleared = relabelSuggestionOutcome(db, redir.id, null);
      assert.equal(cleared.relabel, null);
      assert.equal(cleared.effectiveOutcome, 'redirect');

      // Unknown id returns null.
      assert.equal(relabelSuggestionOutcome(db, 99999, 'accepted'), null);

      // Explicit followedRecommended wins when supplied.
      const explicit = recordSuggestionOutcome(db, {
        sessionId: 'sess-a',
        artifactId: 'card-3',
        rev: 1,
        outcome: 'unclear',
        followedRecommended: false,
      });
      assert.equal(explicit.followedRecommended, false);
    } finally {
      db.close();
    }
  });

  it('computes follow rate excluding neutral outcomes and lets relabel win', () => {
    const db = createFixture();
    try {
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'a1',
        rev: 1,
        outcome: 'accepted',
        now: '2026-12-25T12:00:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'a2',
        rev: 1,
        outcome: 'answered_in_chat',
        now: '2026-12-25T12:01:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'a3',
        rev: 1,
        outcome: 'other_choice',
        now: '2026-12-25T12:02:00.000Z',
      });
      const r4 = recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'a4',
        rev: 1,
        outcome: 'redirect',
        now: '2026-12-25T12:03:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'a5',
        rev: 1,
        outcome: 'changed_mind',
        now: '2026-12-25T12:04:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 10,
        artifactId: 'a6',
        rev: 1,
        outcome: 'unclear',
        now: '2026-12-25T12:05:00.000Z',
      });

      // Before relabel: shown=6, neutral=2, eligible=4, followed=2 -> 0.5
      let stats = suggestionStats(db, { goalId: 10 });
      assert.equal(stats.shown, 6);
      assert.equal(stats.neutral, 2);
      assert.equal(stats.eligible, 4);
      assert.equal(stats.followed, 2);
      assert.equal(stats.relabeled, 0);
      assert.equal(stats.followRate, 0.5);
      assert.deepEqual(stats.byOutcome, {
        accepted: 1,
        other_choice: 1,
        answered_in_chat: 1,
        redirect: 1,
        changed_mind: 1,
        unclear: 1,
      });

      // Relabel redirect -> changed_mind (neutral). Now eligible=3, followed=2 -> 2/3.
      relabelSuggestionOutcome(db, r4.id, 'changed_mind');
      stats = suggestionStats(db, { goalId: 10 });
      assert.equal(stats.shown, 6);
      assert.equal(stats.neutral, 3);
      assert.equal(stats.eligible, 3);
      assert.equal(stats.followed, 2);
      assert.equal(stats.redirect, 0);
      assert.equal(stats.changedMind, 2);
      assert.equal(stats.relabeled, 1);
      assert.ok(Math.abs(stats.followRate - 2 / 3) < 1e-12);

      // Filtering listSuggestionOutcomes by outcome honors relabel.
      assert.equal(listSuggestionOutcomes(db, { outcome: 'redirect' }).length, 0);
      assert.equal(listSuggestionOutcomes(db, { outcome: 'changed_mind' }).length, 2);

      // Relabel redirect -> answered_in_chat (followed). Now eligible=4, followed=3 -> 0.75.
      relabelSuggestionOutcome(db, r4.id, 'answered_in_chat');
      stats = suggestionStats(db, { goalId: 10 });
      assert.equal(stats.eligible, 4);
      assert.equal(stats.followed, 3);
      assert.equal(stats.followRate, 0.75);

      // Goal with only neutral rows yields followRate = null.
      recordSuggestionOutcome(db, {
        sessionId: 's2',
        goalId: 20,
        artifactId: 'b1',
        rev: 1,
        outcome: 'changed_mind',
      });
      const neutralOnly = suggestionStats(db, { goalId: 20 });
      assert.equal(neutralOnly.shown, 1);
      assert.equal(neutralOnly.neutral, 1);
      assert.equal(neutralOnly.eligible, 0);
      assert.equal(neutralOnly.followRate, null);

      // Recent limit window applies cleanly.
      const last2 = suggestionStats(db, { goalId: 10, limit: 2 });
      assert.equal(last2.shown, 2);
      assert.equal(last2.neutral, 2);
      assert.equal(last2.eligible, 0);
      assert.equal(last2.followRate, null);
    } finally {
      db.close();
    }
  });

  it('filters listSuggestionOutcomes by sessionId, goalId, artifactId, rev, time window, and limit', () => {
    const db = createFixture();
    try {
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 1,
        artifactId: 'art-a',
        rev: 1,
        outcome: 'accepted',
        now: '2026-12-25T08:00:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: 1,
        artifactId: 'art-a',
        rev: 2,
        outcome: 'other_choice',
        now: '2026-12-25T09:00:00.000Z',
      });
      recordSuggestionOutcome(db, {
        sessionId: 's2',
        goalId: 2,
        artifactId: 'art-b',
        rev: 1,
        outcome: 'redirect',
        now: '2026-12-25T10:00:00.000Z',
      });

      assert.equal(listSuggestionOutcomes(db, { sessionId: 's1' }).length, 2);
      assert.equal(listSuggestionOutcomes(db, { goalId: 2 }).length, 1);
      assert.equal(listSuggestionOutcomes(db, { artifactId: 'art-a', rev: 2 }).length, 1);
      assert.equal(
        listSuggestionOutcomes(db, {
          since: '2026-12-25T08:30:00.000Z',
          until: '2026-12-25T09:30:00.000Z',
        }).length,
        1,
      );
      assert.equal(listSuggestionOutcomes(db, { limit: 1 })[0].sessionId, 's2');
    } finally {
      db.close();
    }
  });

  it('validates required fields and outcome values', () => {
    const db = createFixture();
    try {
      assert.throws(() =>
        recordSuggestionOutcome(db, { sessionId: '', artifactId: 'a', rev: 1, outcome: 'accepted' }),
      );
      assert.throws(() =>
        recordSuggestionOutcome(db, { sessionId: 's', artifactId: '', rev: 1, outcome: 'accepted' }),
      );
      assert.throws(() =>
        recordSuggestionOutcome(db, { sessionId: 's', artifactId: 'a', rev: 0, outcome: 'accepted' }),
      );
      assert.throws(() =>
        recordSuggestionOutcome(db, { sessionId: 's', artifactId: 'a', rev: 1, outcome: 'bogus' }),
      );

      const row = recordSuggestionOutcome(db, {
        sessionId: 's',
        artifactId: 'a',
        rev: 1,
        outcome: 'accepted',
      });
      assert.throws(() => relabelSuggestionOutcome(db, row.id, 'not_valid'));
      assert.deepEqual(SUGGESTION_OUTCOMES, [
        'accepted',
        'other_choice',
        'answered_in_chat',
        'redirect',
        'changed_mind',
        'unclear',
      ]);
    } finally {
      db.close();
    }
  });
});
