import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatQuestionAnswers,
  parseLoopQuestions,
} from '../src/domain/loop-questions.mjs';

describe('domain/loop-questions', () => {
  describe('parseLoopQuestions', () => {
    it('parses a valid <loop-questions> block', () => {
      const reply = [
        'Need human input before deploying.',
        '<loop-questions>',
        JSON.stringify({
          summary: 'Confirm deploy target and migration strategy',
          questions: [
            {
              id: 'env',
              text: 'Which environment?',
              options: ['staging', 'prod'],
              allowOther: true,
            },
            {
              id: 'migrate',
              text: 'Run migrations first?',
              options: ['yes', 'no'],
              allowOther: false,
            },
          ],
        }),
        '</loop-questions>',
      ].join('\n');

      assert.deepEqual(parseLoopQuestions(reply), {
        summary: 'Confirm deploy target and migration strategy',
        questions: [
          {
            id: 'env',
            text: 'Which environment?',
            options: ['staging', 'prod'],
            allowOther: true,
          },
          {
            id: 'migrate',
            text: 'Run migrations first?',
            options: ['yes', 'no'],
            allowOther: false,
          },
        ],
      });
    });

    it('uses the last <loop-questions> block and strips code fences', () => {
      const reply = [
        '<loop-questions>{"summary":"old","questions":[{"id":"old","text":"Old question?"}]}</loop-questions>',
        'Revised questions:',
        '<loop-questions>',
        '```json',
        JSON.stringify({
          summary: '  Updated summary  ',
          questions: [
            {
              id: 'target',
              text: '  Which branch?  ',
              options: [' main ', '', ' release '],
              allowOther: false,
            },
          ],
        }),
        '```',
        '</loop-questions>',
      ].join('\n');

      assert.deepEqual(parseLoopQuestions(reply), {
        summary: 'Updated summary',
        questions: [
          {
            id: 'target',
            text: 'Which branch?',
            options: ['main', 'release'],
            allowOther: false,
          },
        ],
      });
    });

    it('tolerates plain ``` fences and fills sensible defaults for omitted fields', () => {
      const reply = [
        '<loop-questions>',
        '```',
        '{"questions":[{"text":"Free-form note?"}]}',
        '```',
        '</loop-questions>',
      ].join('\n');

      assert.deepEqual(parseLoopQuestions(reply), {
        summary: '',
        questions: [
          {
            id: 'q1',
            text: 'Free-form note?',
            options: [],
            allowOther: true,
          },
        ],
      });
    });

    it('keeps typed fields without imposing review budgets on loops', () => {
      const questions = [
        { text: 'Pick', kind: 'single_choice', options: [{ label: 'A', suggested: true, hint: 'Fast' }], impact: ' Speed ', target_id: 'path' },
        { text: 'Select', kind: 'multi_choice', options: ['A', 'B'], recommended: ['B'], default: ['A'] },
        { text: 'Proceed?', kind: 'confirm', default: false, requires_consent: true },
        { text: 'When?', kind: 'short_text', recommended: 'Later' },
      ];
      const parsed = parseLoopQuestions('<loop-questions>' + JSON.stringify({ questions }) + '</loop-questions>');
      assert.deepEqual(parsed.questions, [
        { id: 'q1', text: 'Pick', kind: 'single_choice', options: ['A'], allowOther: true,
          recommended: 'A', optionDescriptions: ['Fast'], impact: 'Speed', target_id: 'path' },
        ...questions.slice(1).map((q, i) => ({ id: 'q' + (i + 2), options: [], allowOther: true, ...q })),
      ]);
      assert.equal(formatQuestionAnswers(parsed, { q2: ['A', 'B'], q3: false }), 'Q2 Select: A, B\nQ3 Proceed?: false');
    });

    it('drops bad typed defaults without losing a loop pause', () => {
      const questions = [{ text: 'Select', kind: 'multi_choice', options: ['A'], default: ['X'], recommended: 'A' }];
      const parsed = parseLoopQuestions('<loop-questions>' + JSON.stringify({ questions }) + '</loop-questions>');
      assert.deepEqual(parsed.questions, [{ id: 'q1', text: 'Select', kind: 'multi_choice', options: ['A'], allowOther: true }]);
    });

    it('returns null for missing, malformed, or invalid blocks', () => {
      const cases = [
        null,
        undefined,
        '',
        '   ',
        123,
        'No questions block here.',
        '<loop-questions>{"summary":"s","questions":[{"id":"1","text":"Q?"}]}',
        '<loop-questions></loop-questions>',
        '<loop-questions>```json\n```</loop-questions>',
        '<loop-questions>{not valid json}</loop-questions>',
        '<loop-questions>["q1"]</loop-questions>',
        '<loop-questions>"string"</loop-questions>',
        '<loop-questions>{}</loop-questions>',
        '<loop-questions>{"summary":"s","questions":"not-an-array"}</loop-questions>',
        '<loop-questions>{"summary":"s","questions":[]}</loop-questions>',
        '<loop-questions>{"summary":"s","questions":[{"id":"q1","text":"   "}]}</loop-questions>',
      ];

      for (const input of cases) {
        assert.equal(parseLoopQuestions(input), null);
      }
    });
  });

  describe('formatQuestionAnswers', () => {
    const questions = [
      { id: 'env', text: 'Which environment?', options: ['staging', 'prod'], allowOther: true },
      { id: 'confirm', text: 'Proceed with release?', options: ['yes', 'no'], allowOther: false },
    ];

    it('formats choice and other answers plus optional message into plain reply text', () => {
      const reply = formatQuestionAnswers(
        questions,
        {
          env: { choice: '__other__', other: 'qa-sandbox' },
          confirm: 'yes',
        },
        'Check health endpoint afterwards.',
      );

      assert.equal(
        reply,
        [
          'Q1 Which environment?: qa-sandbox',
          'Q2 Proceed with release?: yes',
          '',
          'Check health endpoint afterwards.',
        ].join('\n'),
      );
    });

    it('supports array answers, object { choice } / { other }, and partial responses', () => {
      assert.equal(
        formatQuestionAnswers(questions, ['staging', { choice: 'no' }]),
        'Q1 Which environment?: staging\nQ2 Proceed with release?: no',
      );

      assert.equal(
        formatQuestionAnswers(questions, { confirm: { other: 'after review' } }),
        'Q2 Proceed with release?: after review',
      );

      assert.equal(
        formatQuestionAnswers(questions, {}, '  Just proceed carefully  '),
        'Just proceed carefully',
      );

      assert.equal(formatQuestionAnswers(questions, {}, ''), '');
    });
  });
});
